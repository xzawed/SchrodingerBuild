import { randomUUID } from 'node:crypto';
import { zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { AuthService } from '../auth/auth-service.js';
import { hashPassword } from '../auth/password.js';
import { generateTotpSecret, totpUri } from '../auth/totp.js';
import { withTx } from '../db/pool.js';
// Type only: that module imports UserDisabledError from this one.
import type { DeployCredentialService } from '../deploy-credentials/deploy-credential-service.js';
import type { KeyService } from '../keys/key-service.js';
import type { LinkService } from '../links/link-service.js';
import type { AuditActor, ProjectService } from '../projects/project-service.js';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const totpSecretContext = (userId: string): string => `totp:${userId}`;

export interface UserSummary {
  id: string;
  email: string;
  role: 'admin' | 'developer';
  disabledAt: string | null;
  state: 'active' | 'pending' | 'locked' | 'disabled';
  /** Raw `locked_at`: stays set while an unlock window is open, when `state` is 'active'. */
  lockedAt: string | null;
}

export class UserNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserNotFoundError';
  }
}

export class UserDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserDisabledError';
  }
}

// The other credential is the link's second factor; without it only a reinvite can recover the account.
export class CredentialMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialMissingError';
  }
}

export class EmailTakenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailTakenError';
  }
}

function rethrowEmailTaken(err: unknown): never {
  const { code, constraint } = err as { code?: string; constraint?: string };
  if (code === '23505' && constraint === 'users_email_key') throw new EmailTakenError('email is taken');
  throw err;
}

interface UserRow {
  id: string;
  email: string;
  role: UserSummary['role'];
  disabled_at: Date | null;
  state: UserSummary['state'];
  locked_at: Date | null;
}

// Unqualified users columns: usable wherever users is the only joined table with these names.
// Locked = locked_at set and no open unlock window.
export const USER_LOCKED_SQL = 'locked_at IS NOT NULL AND (unlock_until IS NULL OR unlock_until <= now())';

// Precedence: disabled > pending > locked > active. An open unlock window does not count as locked.
export const USER_STATE_SQL = `CASE
    WHEN disabled_at IS NOT NULL THEN 'disabled'
    WHEN password_hash IS NULL OR totp_secret_enc IS NULL THEN 'pending'
    WHEN ${USER_LOCKED_SQL} THEN 'locked'
    ELSE 'active'
  END`;

const SUMMARY_COLUMNS = `id, email, role, disabled_at, locked_at, ${USER_STATE_SQL} AS state`;

const CREDENTIAL = {
  totp: { column: 'totp_secret_enc', other: 'password_hash', purpose: 'totp_reset' },
  password: { column: 'password_hash', other: 'totp_secret_enc', purpose: 'password_reset' },
} as const;

const toSummary = (r: UserRow): UserSummary => ({
  id: r.id,
  email: r.email,
  role: r.role,
  disabledAt: r.disabled_at ? r.disabled_at.toISOString() : null,
  state: r.state,
  lockedAt: r.locked_at ? r.locked_at.toISOString() : null,
});

export class UserService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyService;
  readonly #audit: AuditService;

  constructor(pool: pg.Pool, keys: KeyService, audit: AuditService) {
    this.#pool = pool;
    this.#keys = keys;
    this.#audit = audit;
  }

  async create(input: {
    email: string;
    password: string;
    role: 'admin' | 'developer';
  }): Promise<{ id: string; totpUri: string }> {
    const id = randomUUID();
    const email = normalizeEmail(input.email);
    const { passwordHash, secret, sealed } = await this.#newCredentials(id, input.password);
    await this.#pool
      .query('INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, $2, $3, $4, $5)', [
        id,
        email,
        passwordHash,
        sealed,
        input.role,
      ])
      .catch(rethrowEmailTaken);
    return { id, totpUri: totpUri(email, secret) };
  }

  async #newCredentials(userId: string, password: string): Promise<{ passwordHash: string; secret: string; sealed: Buffer }> {
    const secret = generateTotpSecret();
    const passwordHash = await hashPassword(password);
    const plaintext = Buffer.from(secret, 'utf8');
    try {
      return { passwordHash, secret, sealed: this.#keys.sealSecret(totpSecretContext(userId), plaintext) };
    } finally {
      zeroize(plaintext);
    }
  }

  // A pending user (no password, no OTP) and its invite link, in one transaction.
  async invite(
    input: { email: string; role: 'admin' | 'developer' },
    links: LinkService,
    actor: AuditActor & { userId: string },
  ): Promise<{ id: string; inviteUrl: string; expiresAt: string }> {
    const id = randomUUID();
    return withTx(this.#pool, async (c) => {
      await c
        .query('INSERT INTO users (id, email, role) VALUES ($1, $2, $3)', [id, normalizeEmail(input.email), input.role])
        .catch(rethrowEmailTaken);
      await this.#audit.record(
        { ...actor, action: 'user.create', result: 'ok', detail: { targetUserId: id, role: input.role } },
        c,
      );
      const { url, expiresAt } = await links.issue(c, id, 'invite', actor);
      return { id, inviteUrl: url, expiresAt: expiresAt.toISOString() };
    });
  }

  // Lock order: every path takes the users row first. Here the user's sessions lock
  // (revokeAllSessions) comes before account_links rows; disable takes the links first (then the
  // master lock, then sessions). Both orders are safe: whoever takes both holds the users row
  // first, and a transaction that takes only one of them never requests the other. Lockout state
  // is cleared with the credentials it counted failures against, so the pending account never
  // answers ACCOUNT_LOCKED.
  async reinvite(
    userId: string,
    deps: { links: LinkService; auth: AuthService; actor: AuditActor & { userId: string } },
  ): Promise<{ url: string; expiresAt: string }> {
    return withTx(this.#pool, async (c) => {
      const { rowCount } = await c.query(
        `UPDATE users
            SET password_hash = NULL, totp_secret_enc = NULL, failed_password_count = 0, failed_totp_count = 0,
                locked_at = NULL, unlock_until = NULL
          WHERE id = $1 AND disabled_at IS NULL`,
        [userId],
      );
      if (rowCount === 0) {
        const { rowCount: exists } = await c.query('SELECT 1 FROM users WHERE id = $1', [userId]);
        if (exists === 0) throw new UserNotFoundError(`no user ${userId}`);
        throw new UserDisabledError(`user ${userId} is disabled`);
      }
      const counts = await deps.auth.revokeAllSessions(userId, c);
      await this.#audit.record(
        {
          ...deps.actor,
          action: 'session.revoke',
          result: 'ok',
          detail: { targetUserId: userId, ...counts, reason: 'reinvite' },
        },
        c,
      );
      await deps.links.invalidateForUser(c, userId, 'superseded', undefined, deps.actor);
      const { url, expiresAt } = await deps.links.issue(c, userId, 'invite', deps.actor);
      await this.#audit.record(
        { ...deps.actor, action: 'credential.reset', result: 'ok', detail: { kind: 'all', targetUserId: userId } },
        c,
      );
      return { url, expiresAt: expiresAt.toISOString() };
    });
  }

  // Same lock order and lockout reset as reinvite. Every other unused link goes too: a
  // password_reset link cannot succeed once the OTP is cleared, and vice versa.
  async resetCredential(
    userId: string,
    kind: 'totp' | 'password',
    deps: { links: LinkService; auth: AuthService; actor: AuditActor & { userId: string } },
  ): Promise<{ url: string; expiresAt: string }> {
    const { column, other, purpose } = CREDENTIAL[kind];
    return withTx(this.#pool, async (c) => {
      const { rowCount } = await c.query(
        `UPDATE users
            SET ${column} = NULL, failed_password_count = 0, failed_totp_count = 0,
                locked_at = NULL, unlock_until = NULL
          WHERE id = $1 AND disabled_at IS NULL AND ${other} IS NOT NULL`,
        [userId],
      );
      if (rowCount === 0) {
        const { rows } = await c.query<{ disabled: boolean }>(
          'SELECT disabled_at IS NOT NULL AS disabled FROM users WHERE id = $1',
          [userId],
        );
        if (!rows[0]) throw new UserNotFoundError(`no user ${userId}`);
        if (rows[0].disabled) throw new UserDisabledError(`user ${userId} is disabled`);
        throw new CredentialMissingError(`user ${userId} has no ${other}`);
      }
      const counts = await deps.auth.revokeAllSessions(userId, c);
      await this.#audit.record(
        {
          ...deps.actor,
          action: 'session.revoke',
          result: 'ok',
          detail: { targetUserId: userId, ...counts, reason: 'credential_reset' },
        },
        c,
      );
      await deps.links.invalidateForUser(c, userId, 'superseded', undefined, deps.actor);
      const { url, expiresAt } = await deps.links.issue(c, userId, purpose, deps.actor);
      await this.#audit.record(
        { ...deps.actor, action: 'credential.reset', result: 'ok', detail: { kind, targetUserId: userId } },
        c,
      );
      return { url, expiresAt: expiresAt.toISOString() };
    });
  }

  // For the shell command, when no administrator can sign in: unlike reinvite it needs no mail and takes a
  // disabled account. In one transaction, so a failure leaves the account as it was. Same lock order as reinvite.
  // The row is locked before the statement that changes it, for the reason given at LockoutService.
  async resetAdmin(
    userId: string,
    password: string,
    deps: { links: LinkService; auth: AuthService },
  ): Promise<{ totpUri: string }> {
    const { passwordHash, secret, sealed } = await this.#newCredentials(userId, password);
    const via = 'bootstrap';
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ email: string; was_disabled: boolean }>(
        `SELECT email, disabled_at IS NOT NULL AS was_disabled FROM users
          WHERE id = $1 AND role = 'admin' FOR NO KEY UPDATE`,
        [userId],
      );
      const row = rows[0];
      if (!row) throw new UserNotFoundError(`no admin ${userId}`);
      await c.query(
        `UPDATE users
            SET password_hash = $2, totp_secret_enc = $3, totp_last_step = 0, disabled_at = NULL,
                failed_password_count = 0, failed_totp_count = 0, locked_at = NULL, unlock_until = NULL
          WHERE id = $1`,
        [userId, passwordHash, sealed],
      );
      if (row.was_disabled) {
        await this.#audit.record({ action: 'user.enable', result: 'ok', detail: { targetUserId: userId, via } }, c);
      }
      const counts = await deps.auth.revokeAllSessions(userId, c);
      await this.#audit.record(
        {
          action: 'session.revoke',
          result: 'ok',
          detail: { targetUserId: userId, ...counts, reason: 'credential_reset', via },
        },
        c,
      );
      await deps.links.invalidateForUser(c, userId, 'superseded');
      await this.#audit.record(
        { action: 'credential.reset', result: 'ok', detail: { kind: 'all', targetUserId: userId, via } },
        c,
      );
      return { totpUri: totpUri(row.email, secret) };
    });
  }

  // Credentials stay as they were (spec §7); an already active user is a silent no-op.
  async enable(userId: string, actor: AuditActor & { userId: string }): Promise<void> {
    await withTx(this.#pool, async (c) => {
      const { rowCount } = await c.query(
        'UPDATE users SET disabled_at = NULL WHERE id = $1 AND disabled_at IS NOT NULL',
        [userId],
      );
      if (rowCount === 0) {
        const { rowCount: exists } = await c.query('SELECT 1 FROM users WHERE id = $1', [userId]);
        if (exists === 0) throw new UserNotFoundError(`no user ${userId}`);
        return;
      }
      await this.#audit.record({ ...actor, action: 'user.enable', result: 'ok', detail: { targetUserId: userId } }, c);
    });
  }

  async list(): Promise<UserSummary[]> {
    const { rows } = await this.#pool.query<UserRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM users ORDER BY created_at, email`,
    );
    return rows.map(toSummary);
  }

  async get(id: string): Promise<UserSummary> {
    const { rows } = await this.#pool.query<UserRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) throw new UserNotFoundError(`no user ${id}`);
    return toSummary(rows[0]!);
  }

  async findByEmail(email: string): Promise<UserSummary | undefined> {
    const { rows } = await this.#pool.query<UserRow>(`SELECT ${SUMMARY_COLUMNS} FROM users WHERE email = $1`, [
      normalizeEmail(email),
    ]);
    return rows[0] && toSummary(rows[0]);
  }

  async hasAdmin(): Promise<boolean> {
    const { rows } = await this.#pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AS exists`,
    );
    return rows[0]!.exists;
  }

  // Lock order: the user's row, their account_links rows, the deploy credentials they made, then
  // rotateKeysForUser's master-key and project locks.
  async disable(
    userId: string,
    deps: {
      auth: AuthService;
      projects: ProjectService;
      links: LinkService;
      credentials: DeployCredentialService;
      actor?: AuditActor;
    },
  ): Promise<{ rotatedProjects: string[]; revokedDeployCredentials: number }> {
    const actor = deps.actor ?? {};
    return withTx(this.#pool, async (c) => {
      // rotateKeysForUser takes the master lock while this row lock is held: no master-lock holder
      // may ever wait on a users row lock.
      const { rowCount } = await c.query(
        'UPDATE users SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL',
        [userId],
      );
      if (rowCount === 0) {
        const { rowCount: exists } = await c.query('SELECT 1 FROM users WHERE id = $1', [userId]);
        if (exists === 0) throw new UserNotFoundError(`no user ${userId}`);
        return { rotatedProjects: [], revokedDeployCredentials: 0 };
      }
      // Before the master lock is taken: holding it while waiting on account_links rows would
      // stall rewrap and rotation behind a link transaction.
      await deps.links.invalidateForUser(c, userId, 'disabled', undefined, actor);
      const revokedDeployCredentials = await deps.credentials.revokeForCreator(c, userId, actor);
      const rotatedProjects = await deps.projects.rotateKeysForUser(userId, c, actor);
      await this.#audit.record(
        {
          ...actor,
          action: 'user.disable',
          result: 'ok',
          detail: { targetUserId: userId, rotatedProjects, revokedDeployCredentials },
        },
        c,
      );
      const counts = await deps.auth.revokeAllSessions(userId, c);
      await this.#audit.record(
        {
          ...actor,
          action: 'session.revoke',
          result: 'ok',
          detail: { targetUserId: userId, ...counts, reason: 'user_disabled' },
        },
        c,
      );
      return { rotatedProjects, revokedDeployCredentials };
    });
  }

  // Run at startup: otherwise a missing or wrong ROOT_KEY_PREVIOUS only surfaces as failed logins.
  async verifySealedSecrets(): Promise<void> {
    const { rows } = await this.#pool.query<{ id: string; totp_secret_enc: Buffer }>(
      'SELECT id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL',
    );
    this.#keys.assertSealedSecretsOpen(
      rows.map((r) => ({ context: totpSecretContext(r.id), sealed: r.totp_secret_enc })),
    );
  }

  async resealSecrets(actor: AuditActor = {}): Promise<number> {
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ id: string; totp_secret_enc: Buffer }>(
        'SELECT id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL ORDER BY id FOR NO KEY UPDATE',
      );
      let resealed = 0;
      for (const row of rows) {
        const sealed = this.#keys.resealSecret(totpSecretContext(row.id), row.totp_secret_enc);
        if (!sealed) continue;
        await c.query('UPDATE users SET totp_secret_enc = $2 WHERE id = $1', [row.id, sealed]);
        resealed++;
      }
      await this.#audit.record({ ...actor, action: 'root_key.rewrap', result: 'ok', detail: { resealed } }, c);
      return resealed;
    });
  }
}
