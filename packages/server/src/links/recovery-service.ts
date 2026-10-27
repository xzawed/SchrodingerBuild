import { zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import QRCode from 'qrcode';
import type { AuditService } from '../audit/audit-service.js';
import type { LockoutService } from '../auth/lockout.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../auth/password.js';
import { generateTotpSecret, matchTotpStep, totpUri } from '../auth/totp.js';
import { withTx } from '../db/pool.js';
import type { KeyService } from '../keys/key-service.js';
import type { MailDispatcher } from '../mail/dispatcher.js';
import { credentialChangedMail } from '../mail/templates.js';
import { totpSecretContext } from '../users/user-service.js';
import { type ActiveLink, type LinkPurpose, type LinkService, type LinkStep, LinkNotActiveError } from './link-service.js';

// `retry` carries the step token only when it was verified (a wrong new OTP code), so the page can
// ask for the code again; without it the flow restarts at the second factor.
export type StepResult =
  | { kind: 'invalid' }
  | { kind: 'retry'; remaining: number; stepToken?: string }
  | { kind: 'qr'; stepToken: string; svg: string; manualKey: string }
  | { kind: 'password_form'; stepToken: string }
  | { kind: 'done' };

// The step token was verified before the password was judged weak.
export interface WeakResult {
  kind: 'weak';
  stepToken: string;
}

interface LockedUser {
  totp_secret_enc: Buffer | null;
  totp_last_step: string;
}

const INVALID = { kind: 'invalid' } as const;
const DONE = { kind: 'done' } as const;

// Lock order inside every transaction: the users row (#lockUser, openWindow) before any
// account_links row (LinkService). Failures inside a transaction pass its client to recordFailure
// and return normally so the counted attempt commits. Account lockout counters are never touched.
export class RecoveryService {
  readonly #pool: pg.Pool;
  readonly #links: LinkService;
  readonly #lockout: LockoutService;
  readonly #keys: KeyService;
  readonly #mail: MailDispatcher;
  readonly #audit: AuditService;

  constructor(
    pool: pg.Pool,
    links: LinkService,
    lockout: LockoutService,
    keys: KeyService,
    mail: MailDispatcher,
    audit: AuditService,
  ) {
    this.#pool = pool;
    this.#links = links;
    this.#lockout = lockout;
    this.#keys = keys;
    this.#mail = mail;
    this.#audit = audit;
  }

  async unlock(token: string): Promise<'done' | 'already' | 'invalid'> {
    const link = await this.#active(token, 'unlock');
    if (!link) return 'invalid';
    return this.#orInvalid('invalid', () =>
      withTx(this.#pool, async (c) => {
        await this.#lockUser(c, link.userId);
        // openWindow records account.unlock {via:'email'} itself.
        const opened = await this.#lockout.openWindow(c, link.userId);
        await this.#consume(c, link.id);
        return opened ? 'done' : 'already';
      }),
    );
  }

  async totpVerifyPassword(token: string, password: string): Promise<StepResult> {
    const link = await this.#active(token, 'totp_reset');
    if (!link) return INVALID;
    const { rows } = await this.#pool.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [link.userId],
    );
    const hash = rows[0]?.password_hash;
    if (!hash || !(await verifyPassword(password, hash))) return this.#failure(link.id, 'password');

    const secret = generateTotpSecret();
    return this.#orInvalid<StepResult>(INVALID, async () => {
      const stepToken = await withTx(this.#pool, async (c) => {
        await this.#lockUser(c, link.userId);
        await this.#links.setPendingTotp(c, link.id, secret);
        return this.#links.beginStep(c, link.id, 'password');
      });
      const svg = await QRCode.toString(totpUri(link.email, secret), { type: 'svg' });
      return { kind: 'qr', stepToken, svg, manualKey: secret.match(/.{1,4}/g)!.join(' ') };
    });
  }

  async totpComplete(token: string, stepToken: string, code: string): Promise<StepResult> {
    const link = await this.#active(token, 'totp_reset');
    if (!link) return INVALID;
    const result = await this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', c);
        const pending = await this.#links.openPendingTotp(c, link.id);
        if (pending === undefined) return this.#failure(link.id, 'step_token', c);
        const step = matchTotpStep(pending, code);
        if (step === null) {
          const failed = await this.#failure(link.id, 'new_totp', c);
          return failed.kind === 'retry' ? { ...failed, stepToken } : failed;
        }
        const plaintext = Buffer.from(pending, 'utf8');
        let sealed: Buffer;
        try {
          sealed = this.#keys.sealSecret(totpSecretContext(link.userId), plaintext);
        } finally {
          zeroize(plaintext);
        }
        await c.query('UPDATE users SET totp_secret_enc = $2, totp_last_step = $3 WHERE id = $1', [
          link.userId,
          sealed,
          step,
        ]);
        await this.#consume(c, link.id);
        await this.#recordChange(c, link.userId, 'totp');
        return DONE;
      }),
    );
    if (result.kind === 'done') this.#notifyChange(link, 'totp');
    return result;
  }

  async passwordVerifyTotp(token: string, code: string): Promise<StepResult> {
    const link = await this.#active(token, 'password_reset');
    if (!link) return INVALID;
    return this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        const user = await this.#lockUser(c, link.userId);
        const step = user.totp_secret_enc ? this.#matchCurrentTotp(link.userId, user.totp_secret_enc, code) : null;
        // A replayed code (step not after totp_last_step) counts like a wrong one.
        if (step === null || step <= Number(user.totp_last_step)) return this.#failure(link.id, 'totp', c);
        await c.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [link.userId, step]);
        return { kind: 'password_form', stepToken: await this.#links.beginStep(c, link.id, 'totp') };
      }),
    );
  }

  async passwordComplete(
    token: string,
    stepToken: string,
    password: string,
    confirm: string,
  ): Promise<StepResult | WeakResult> {
    const link = await this.#active(token, 'password_reset');
    if (!link) return INVALID;
    if (password.length < MIN_PASSWORD_LENGTH || password !== confirm) {
      return this.#orInvalid<StepResult | WeakResult>(INVALID, () =>
        withTx(this.#pool, async (c): Promise<StepResult | WeakResult> => {
          await this.#lockUser(c, link.userId);
          if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', c);
          return { kind: 'weak', stepToken };
        }),
      );
    }

    const passwordHash = await hashPassword(password);
    const result = await this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', c);
        await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [link.userId, passwordHash]);
        await this.#consume(c, link.id);
        await this.#recordChange(c, link.userId, 'password');
        return DONE;
      }),
    );
    if (result.kind === 'done') this.#notifyChange(link, 'password');
    return result;
  }

  async #active(token: string, purpose: LinkPurpose): Promise<ActiveLink | undefined> {
    const link = await this.#links.findActive(token);
    return link?.purpose === purpose ? link : undefined;
  }

  // A link that dies between the check and the write (LinkNotActiveError) shows the invalid page.
  async #orInvalid<T>(invalid: T, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof LinkNotActiveError) return invalid;
      throw err;
    }
  }

  async #lockUser(c: pg.PoolClient, userId: string): Promise<LockedUser> {
    const { rows } = await c.query<LockedUser>(
      `SELECT totp_secret_enc, totp_last_step FROM users
        WHERE id = $1 AND disabled_at IS NULL FOR NO KEY UPDATE`,
      [userId],
    );
    if (!rows[0]) throw new LinkNotActiveError(`user ${userId} is not active`);
    return rows[0];
  }

  async #consume(c: pg.PoolClient, linkId: string): Promise<void> {
    if (!(await this.#links.consume(c, linkId))) throw new LinkNotActiveError(`link ${linkId} is not active`);
  }

  async #failure(linkId: string, step: LinkStep, c?: pg.PoolClient): Promise<StepResult> {
    const { invalidated, remaining } = await this.#links.recordFailure(linkId, step, c);
    return invalidated ? INVALID : { kind: 'retry', remaining };
  }

  #matchCurrentTotp(userId: string, sealed: Buffer, code: string): number | null {
    const secret = this.#keys.openSecret(totpSecretContext(userId), sealed);
    try {
      return matchTotpStep(secret.toString('utf8'), code);
    } finally {
      zeroize(secret);
    }
  }

  async #recordChange(c: pg.PoolClient, userId: string, kind: 'password' | 'totp'): Promise<void> {
    await this.#audit.record({ userId, action: 'credential.change', result: 'ok', detail: { kind } }, c);
  }

  // Called only after the transaction that changed the credential has committed.
  #notifyChange(link: ActiveLink, kind: 'password' | 'totp'): void {
    this.#mail.dispatch(credentialChangedMail(link.email, kind), { purpose: 'credential_changed', userId: link.userId });
  }
}
