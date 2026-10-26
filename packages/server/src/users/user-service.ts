import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { hashPassword } from '../auth/password.js';
import { generateTotpSecret, totpUri } from '../auth/totp.js';
import type { KeyService } from '../keys/key-service.js';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export const totpSecretContext = (userId: string): string => `totp:${userId}`;

export interface UserSummary {
  id: string;
  email: string;
  role: 'admin' | 'developer';
  disabledAt: string | null;
}

export class UserNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserNotFoundError';
  }
}

interface UserRow {
  id: string;
  email: string;
  role: UserSummary['role'];
  disabled_at: Date | null;
}

const toSummary = (r: UserRow): UserSummary => ({
  id: r.id,
  email: r.email,
  role: r.role,
  disabledAt: r.disabled_at ? r.disabled_at.toISOString() : null,
});

export class UserService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyService;

  constructor(pool: pg.Pool, keys: KeyService) {
    this.#pool = pool;
    this.#keys = keys;
  }

  async create(input: {
    email: string;
    password: string;
    role: 'admin' | 'developer';
  }): Promise<{ id: string; totpUri: string }> {
    const id = randomUUID();
    const email = normalizeEmail(input.email);
    const secret = generateTotpSecret();
    const passwordHash = await hashPassword(input.password);
    const sealed = this.#keys.sealSecret(totpSecretContext(id), Buffer.from(secret, 'utf8'));
    await this.#pool.query(
      'INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, $2, $3, $4, $5)',
      [id, email, passwordHash, sealed, input.role],
    );
    return { id, totpUri: totpUri(email, secret) };
  }

  async list(): Promise<UserSummary[]> {
    const { rows } = await this.#pool.query<UserRow>(
      'SELECT id, email, role, disabled_at FROM users ORDER BY created_at, email',
    );
    return rows.map(toSummary);
  }

  async get(id: string): Promise<UserSummary> {
    const { rows } = await this.#pool.query<UserRow>(
      'SELECT id, email, role, disabled_at FROM users WHERE id = $1',
      [id],
    );
    if (rows.length === 0) throw new UserNotFoundError(`no user ${id}`);
    return toSummary(rows[0]!);
  }

  async hasAdmin(): Promise<boolean> {
    const { rows } = await this.#pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AS exists`,
    );
    return rows[0]!.exists;
  }
}
