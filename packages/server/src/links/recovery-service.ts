import { randomInt } from 'node:crypto';
import { zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import QRCode from 'qrcode';
import type { AuditService } from '../audit/audit-service.js';
import type { RequestMeta } from '../auth/auth-service.js';
import type { LockoutService } from '../auth/lockout.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../auth/password.js';
import { generateTotpSecret, matchTotpStep, totpUri } from '../auth/totp.js';
import { withTx } from '../db/pool.js';
import type { KeyService } from '../keys/key-service.js';
import type { MailDispatcher } from '../mail/dispatcher.js';
import { credentialChangedMail, inviteCodeMail } from '../mail/templates.js';
import { totpSecretContext } from '../users/user-service.js';
import {
  type ActiveLink,
  EMAIL_CODE_TTL_MIN,
  type LinkPurpose,
  type LinkService,
  type LinkStep,
  LinkNotActiveError,
} from './link-service.js';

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

export type InviteOpenResult = { kind: 'code_form'; resent: boolean } | { kind: 'invalid' };

type ChangedKind = 'password' | 'totp' | 'all';

interface LockedUser {
  totp_secret_enc: Buffer | null;
  totp_last_step: string;
}

const INVALID = { kind: 'invalid' } as const;
const DONE = { kind: 'done' } as const;

const newEmailCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');
const isWeak = (password: string, confirm: string): boolean =>
  password.length < MIN_PASSWORD_LENGTH || password !== confirm;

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

  async unlock(token: string, meta: RequestMeta): Promise<'done' | 'already' | 'invalid'> {
    const link = await this.#active(token, 'unlock');
    if (!link) return 'invalid';
    return this.#orInvalid('invalid', () =>
      withTx(this.#pool, async (c) => {
        await this.#lockUser(c, link.userId);
        // openWindow records account.unlock {via:'email'} itself.
        const opened = await this.#lockout.openWindow(c, link.userId, meta);
        await this.#consume(c, link.id, meta);
        return opened ? 'done' : 'already';
      }),
    );
  }

  async totpVerifyPassword(token: string, password: string, meta: RequestMeta): Promise<StepResult> {
    const link = await this.#active(token, 'totp_reset');
    if (!link) return INVALID;
    const { rows } = await this.#pool.query<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [link.userId],
    );
    const hash = rows[0]?.password_hash;
    if (!hash || !(await verifyPassword(password, hash))) return this.#failure(link.id, 'password', meta);

    const secret = generateTotpSecret();
    return this.#orInvalid<StepResult>(INVALID, async () => {
      const stepToken = await withTx(this.#pool, async (c) => {
        await this.#lockUser(c, link.userId);
        await this.#links.setPendingTotp(c, link.id, secret);
        return this.#links.beginStep(c, link.id, 'password', meta);
      });
      return this.#qr(link, secret, stepToken);
    });
  }

  async totpComplete(token: string, stepToken: string, code: string, meta: RequestMeta): Promise<StepResult> {
    return this.#completeEnrolment(token, 'totp_reset', 'totp', stepToken, code, meta);
  }

  async passwordVerifyTotp(token: string, code: string, meta: RequestMeta): Promise<StepResult> {
    const link = await this.#active(token, 'password_reset');
    if (!link) return INVALID;
    return this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        const user = await this.#lockUser(c, link.userId);
        const step = user.totp_secret_enc ? this.#matchCurrentTotp(link.userId, user.totp_secret_enc, code) : null;
        // A replayed code (step not after totp_last_step) counts like a wrong one.
        if (step === null || step <= Number(user.totp_last_step)) return this.#failure(link.id, 'totp', meta, c);
        await c.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [link.userId, step]);
        return { kind: 'password_form', stepToken: await this.#links.beginStep(c, link.id, 'totp', meta) };
      }),
    );
  }

  async passwordComplete(
    token: string,
    stepToken: string,
    password: string,
    confirm: string,
    meta: RequestMeta,
  ): Promise<StepResult | WeakResult> {
    const link = await this.#active(token, 'password_reset');
    if (!link) return INVALID;
    if (isWeak(password, confirm)) return this.#weak(link, stepToken, meta);

    const passwordHash = await hashPassword(password);
    const result = await this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', meta, c);
        await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [link.userId, passwordHash]);
        await this.#consume(c, link.id, meta);
        await this.#recordChange(c, link.userId, 'password', meta);
        return DONE;
      }),
    );
    if (result.kind === 'done') this.#notifyChange(link, 'password');
    return result;
  }

  // The one GET with a side effect (spec §4.2): it only stores and mails a fresh code, at most once
  // per EMAIL_CODE_RESEND_SEC. The code goes only to the invited address, so a prefetch is harmless.
  async inviteOpen(token: string): Promise<InviteOpenResult> {
    const link = await this.#active(token, 'invite');
    if (!link) return INVALID;
    return this.#orInvalid<InviteOpenResult>(INVALID, async () => ({
      kind: 'code_form',
      resent: await this.#sendEmailCode(link),
    }));
  }

  async inviteResend(token: string): Promise<'sent' | 'too_soon' | 'invalid'> {
    const link = await this.#active(token, 'invite');
    if (!link) return 'invalid';
    return this.#orInvalid('invalid', async () => ((await this.#sendEmailCode(link)) ? 'sent' : 'too_soon'));
  }

  async inviteVerifyCode(token: string, code: string, meta: RequestMeta): Promise<StepResult> {
    const link = await this.#active(token, 'invite');
    if (!link) return INVALID;
    return this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.useEmailCode(c, link.id, code))) return this.#failure(link.id, 'email_code', meta, c);
        // A repeated verification restarts (spec §4.2): an earlier password and pending secret are dropped.
        await c.query('UPDATE users SET password_hash = NULL WHERE id = $1', [link.userId]);
        await this.#links.clearPendingTotp(c, link.id);
        return { kind: 'password_form', stepToken: await this.#links.beginStep(c, link.id, 'email_code', meta) };
      }),
    );
  }

  // Keeps the step token from inviteVerifyCode. The user stays pending (totp_secret_enc NULL) until
  // inviteComplete; submitting again replaces both the password and the pending secret.
  async invitePassword(
    token: string,
    stepToken: string,
    password: string,
    confirm: string,
    meta: RequestMeta,
  ): Promise<StepResult | WeakResult> {
    const link = await this.#active(token, 'invite');
    if (!link) return INVALID;
    if (isWeak(password, confirm)) return this.#weak(link, stepToken, meta);

    const passwordHash = await hashPassword(password);
    const secret = generateTotpSecret();
    return this.#orInvalid<StepResult>(INVALID, async () => {
      const failed = await withTx(this.#pool, async (c): Promise<StepResult | undefined> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', meta, c);
        await c.query('UPDATE users SET password_hash = $2 WHERE id = $1', [link.userId, passwordHash]);
        await this.#links.setPendingTotp(c, link.id, secret);
        return undefined;
      });
      return failed ?? this.#qr(link, secret, stepToken);
    });
  }

  async inviteComplete(token: string, stepToken: string, code: string, meta: RequestMeta): Promise<StepResult> {
    return this.#completeEnrolment(token, 'invite', 'all', stepToken, code, meta);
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

  async #consume(c: pg.PoolClient, linkId: string, meta: RequestMeta): Promise<void> {
    if (!(await this.#links.consume(c, linkId, meta))) throw new LinkNotActiveError(`link ${linkId} is not active`);
  }

  async #failure(linkId: string, step: LinkStep, meta: RequestMeta, c?: pg.PoolClient): Promise<StepResult> {
    const { invalidated, remaining } = await this.#links.recordFailure(linkId, step, c, meta);
    return invalidated ? INVALID : { kind: 'retry', remaining };
  }

  // A weak password is not counted, but the step token is checked (and a wrong one counted) first.
  async #weak(link: ActiveLink, stepToken: string, meta: RequestMeta): Promise<StepResult | WeakResult> {
    return this.#orInvalid<StepResult | WeakResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult | WeakResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', meta, c);
        return { kind: 'weak', stepToken };
      }),
    );
  }

  async #qr(link: ActiveLink, secret: string, stepToken: string): Promise<StepResult> {
    const svg = await QRCode.toString(totpUri(link.email, secret), { type: 'svg' });
    return { kind: 'qr', stepToken, svg, manualKey: secret.match(/.{1,4}/g)!.join(' ') };
  }

  // Moves the pending secret of a totp_reset or invite link into the user once its code matches.
  async #completeEnrolment(
    token: string,
    purpose: 'totp_reset' | 'invite',
    kind: ChangedKind,
    stepToken: string,
    code: string,
    meta: RequestMeta,
  ): Promise<StepResult> {
    const link = await this.#active(token, purpose);
    if (!link) return INVALID;
    const result = await this.#orInvalid<StepResult>(INVALID, () =>
      withTx(this.#pool, async (c): Promise<StepResult> => {
        await this.#lockUser(c, link.userId);
        if (!(await this.#links.checkStep(c, link.id, stepToken))) return this.#failure(link.id, 'step_token', meta, c);
        const pending = await this.#links.openPendingTotp(c, link.id);
        if (pending === undefined) return this.#failure(link.id, 'step_token', meta, c);
        const step = matchTotpStep(pending, code);
        if (step === null) {
          const failed = await this.#failure(link.id, 'new_totp', meta, c);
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
        await this.#consume(c, link.id, meta);
        await this.#recordChange(c, link.userId, kind, meta);
        return DONE;
      }),
    );
    if (result.kind === 'done') this.#notifyChange(link, kind);
    return result;
  }

  // The code is stored and mailed only after its transaction commits; false when one was sent
  // less than EMAIL_CODE_RESEND_SEC ago.
  async #sendEmailCode(link: ActiveLink): Promise<boolean> {
    const code = newEmailCode();
    const stored = await withTx(this.#pool, async (c) => {
      await this.#lockUser(c, link.userId);
      return this.#links.setEmailCode(c, link.id, code);
    });
    if (stored) {
      this.#mail.dispatch(inviteCodeMail(link.email, code, EMAIL_CODE_TTL_MIN), {
        purpose: 'invite_code',
        userId: link.userId,
      });
    }
    return stored;
  }

  #matchCurrentTotp(userId: string, sealed: Buffer, code: string): number | null {
    const secret = this.#keys.openSecret(totpSecretContext(userId), sealed);
    try {
      return matchTotpStep(secret.toString('utf8'), code);
    } finally {
      zeroize(secret);
    }
  }

  async #recordChange(c: pg.PoolClient, userId: string, kind: ChangedKind, meta: RequestMeta): Promise<void> {
    await this.#audit.record({ ...meta, userId, action: 'credential.change', result: 'ok', detail: { kind } }, c);
  }

  // Called only after the transaction that changed the credential has committed.
  #notifyChange(link: ActiveLink, kind: ChangedKind): void {
    this.#mail.dispatch(credentialChangedMail(link.email, kind), { purpose: 'credential_changed', userId: link.userId });
  }
}
