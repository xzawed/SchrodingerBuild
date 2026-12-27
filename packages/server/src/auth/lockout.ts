import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import type { LinkService } from '../links/link-service.js';
import type { MailDispatcher } from '../mail/dispatcher.js';
import { unlockMail } from '../mail/templates.js';
import type { AuditActor } from '../projects/project-service.js';
import { USER_LOCKED_SQL as LOCKED, UserDisabledError, UserNotFoundError } from '../users/user-service.js';
import type { RequestMeta } from './auth-service.js';

export const UNLOCK_MAIL_INTERVAL_MIN = 15;

const NOT_LOCKED = `NOT (${LOCKED})`;

interface PendingMail {
  to: string;
  url: string;
  userId: string;
}

// Only the users row is locked here (no advisory locks). links.issue locks the same row again and
// then account_links rows, which keeps LinkService's order: users row before account_links rows.
// The row is locked in one statement and changed in the next. A single statement that does both goes back to
// the row version of its snapshot for the change, and deadlocks with a waiter that holds that version while
// it waits for this transaction.
export class LockoutService {
  readonly #pool: pg.Pool;
  readonly #links: LinkService;
  readonly #mail: MailDispatcher;
  readonly #audit: AuditService;
  readonly #cfg: Pick<Config, 'lockTotpThreshold' | 'lockPasswordThreshold' | 'unlockWindowMin'>;

  constructor(
    pool: pg.Pool,
    links: LinkService,
    mail: MailDispatcher,
    audit: AuditService,
    cfg: Pick<Config, 'lockTotpThreshold' | 'lockPasswordThreshold' | 'unlockWindowMin'>,
  ) {
    this.#pool = pool;
    this.#links = links;
    this.#mail = mail;
    this.#audit = audit;
    this.#cfg = cfg;
  }

  // A wrong OTP raises both counters: the password limit then ends any series of different passwords after
  // the same number of tries, whether or not the right one was among them. `passwordHash` is the one the login
  // checked: a failure against a password that has been replaced since says nothing about the new one.
  async recordFailure(userId: string, passwordHash: string, kind: 'password' | 'totp', meta: RequestMeta): Promise<void> {
    const { lockPasswordThreshold, lockTotpThreshold } = this.#cfg;
    // In terms of the row before this failure is added; $2 is 1 for a wrong OTP and 0 for a wrong password.
    const reached = '(failed_password_count + 1 >= $3 OR failed_totp_count + $2 >= $4)';
    const pending = await withTx(this.#pool, async (c) => {
      // The lock waits for changes in flight and reads the latest version, so `in_window` is the state this
      // increment applies to. A closed lock is skipped: it cannot lock again, so concurrent failures lock once.
      // A reset that committed after the login read the row leaves another hash or a pending account: not counted.
      const { rows: current } = await c.query<{ in_window: boolean }>(
        `SELECT locked_at IS NOT NULL AS in_window FROM users
          WHERE id = $1 AND disabled_at IS NULL AND ${NOT_LOCKED}
            AND password_hash = $2 AND totp_secret_enc IS NOT NULL
          FOR NO KEY UPDATE`,
        [userId, passwordHash],
      );
      if (!current[0]) return undefined;
      const { rows } = await c.query<{ email: string; passwords: number; totps: number }>(
        `UPDATE users
            SET failed_password_count = failed_password_count + 1,
                failed_totp_count = failed_totp_count + $2,
                locked_at = CASE WHEN ${reached} THEN coalesce(locked_at, now()) ELSE locked_at END,
                unlock_until = CASE WHEN ${reached} THEN NULL ELSE unlock_until END
          WHERE id = $1
          RETURNING email, failed_password_count AS passwords, failed_totp_count AS totps`,
        [userId, kind === 'totp' ? 1 : 0, lockPasswordThreshold, lockTotpThreshold],
      );
      const row = rows[0]!;
      const byTotp = row.totps >= lockTotpThreshold;
      if (!byTotp && row.passwords < lockPasswordThreshold) return undefined;
      await this.#audit.record(
        current[0].in_window
          ? { userId, action: 'account.relock', result: 'ok', ip: meta.ip, client: meta.client, detail: { reason: 'failures' } }
          : {
              userId,
              action: 'account.lock',
              result: 'ok',
              ip: meta.ip,
              client: meta.client,
              detail: byTotp ? { kind: 'totp', failedCount: row.totps } : { kind: 'password', failedCount: row.passwords },
            },
        c,
      );
      return this.#claimUnlockMail(c, userId, row.email);
    });
    this.#send(pending);
  }

  async onLockedAttempt(userId: string, email: string): Promise<void> {
    this.#send(await withTx(this.#pool, (c) => this.#claimUnlockMail(c, userId, email)));
  }

  async openWindow(c: pg.PoolClient, userId: string, meta: RequestMeta = {}): Promise<boolean> {
    const { rowCount } = await c.query(
      `UPDATE users
          SET unlock_until = now() + make_interval(mins => $2), failed_password_count = 0, failed_totp_count = 0
        WHERE id = $1 AND ${LOCKED}`,
      [userId, this.#cfg.unlockWindowMin],
    );
    if (rowCount === 0) return false;
    await this.#audit.record({ ...meta, userId, action: 'account.unlock', result: 'ok', detail: { via: 'email' } }, c);
    return true;
  }

  // Resets lock, window and counters whether or not the account is locked (spec §7); returns
  // whether it was locked. Unused unlock links die with the lock (users row first, then links).
  async unlock(c: pg.PoolClient, userId: string, via: 'admin' | 'bootstrap', actor: AuditActor): Promise<boolean> {
    const { rows } = await c.query<{ was_locked: boolean }>(
      'SELECT locked_at IS NOT NULL AS was_locked FROM users WHERE id = $1 AND disabled_at IS NULL FOR NO KEY UPDATE',
      [userId],
    );
    if (!rows[0]) {
      const { rowCount } = await c.query('SELECT 1 FROM users WHERE id = $1', [userId]);
      if (rowCount === 0) throw new UserNotFoundError(`no user ${userId}`);
      throw new UserDisabledError(`user ${userId} is disabled`);
    }
    await c.query(
      `UPDATE users
          SET locked_at = NULL, unlock_until = NULL, failed_password_count = 0, failed_totp_count = 0
        WHERE id = $1`,
      [userId],
    );
    await this.#links.invalidateForUser(c, userId, 'superseded', ['unlock'], actor);
    await this.#audit.record(
      { ...actor, action: 'account.unlock', result: 'ok', detail: { via, targetUserId: userId } },
      c,
    );
    return rows[0].was_locked;
  }

  async sweepExpiredWindows(): Promise<number> {
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id FROM users
          WHERE locked_at IS NOT NULL AND unlock_until <= now()
          ORDER BY id FOR NO KEY UPDATE`,
      );
      if (rows.length === 0) return 0;
      await c.query('UPDATE users SET unlock_until = NULL WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      for (const { id } of rows) {
        await this.#audit.record(
          { userId: id, action: 'account.relock', result: 'ok', detail: { reason: 'window_expired' } },
          c,
        );
      }
      return rows.length;
    });
  }

  // Claims the per-account mail slot and issues the link in the caller's transaction; the mail
  // itself goes out only after that transaction commits (#send).
  async #claimUnlockMail(c: pg.PoolClient, userId: string, to: string): Promise<PendingMail | undefined> {
    const { rowCount } = await c.query(
      `UPDATE users SET last_unlock_mail_at = now()
        WHERE id = $1 AND disabled_at IS NULL AND ${LOCKED}
          AND (last_unlock_mail_at IS NULL OR last_unlock_mail_at <= now() - make_interval(mins => $2))`,
      [userId, UNLOCK_MAIL_INTERVAL_MIN],
    );
    if (rowCount === 0) return undefined;
    const { url } = await this.#links.issue(c, userId, 'unlock', {});
    return { to, url, userId };
  }

  #send(pending: PendingMail | undefined): void {
    if (!pending) return;
    this.#mail.dispatch(unlockMail(pending.to, pending.url, this.#cfg.unlockWindowMin), {
      purpose: 'unlock',
      userId: pending.userId,
    });
  }
}
