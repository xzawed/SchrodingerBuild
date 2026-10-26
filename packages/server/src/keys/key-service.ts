import { randomUUID } from 'node:crypto';
import { DecryptionError, generateKey, unwrapKey, wrapKey, zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import { withTx } from '../db/pool.js';
import type { AuditActor } from '../projects/project-service.js';
import type { KeyProvider } from './key-provider.js';

export class RootKeyMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RootKeyMismatchError';
  }
}

export class UnknownRootKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownRootKeyError';
  }
}

export class KeyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyNotFoundError';
  }
}

export class KeyDestroyedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyDestroyedError';
  }
}

export class KeyActiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyActiveError';
  }
}

export interface ProjectKey {
  version: number;
  key: Buffer;
  status: 'active' | 'readonly';
}

// Outside the int4 range of hashtext(), so it never collides with a per-project lock.
const MASTER_LOCK_KEY = 0x73626d6173746572n.toString();
const DAY_MS = 24 * 60 * 60 * 1000;

const masterContext = (masterKeyId: string): string => `master:${masterKeyId}`;
const dekContext = (projectId: string, version: number): string => `dek:${projectId}:${version}`;
const secretContext = (context: string): string => `secret:${context}`;

interface MasterRow {
  id: string;
  root_key_id: string;
  wrapped: Buffer | null;
}

interface MasterKey {
  id: string;
  key: Buffer;
}

interface DataKeyRow {
  project_id: string;
  version: number;
  status: 'active' | 'readonly' | 'destroyed';
  wrapped: Buffer | null;
  master_key_id: string | null;
  master_root_key_id: string | null;
  master_wrapped: Buffer | null;
}

function parseSealed(sealed: Buffer): { rootKeyId: string; wrapped: Buffer } {
  const idLength = sealed[0];
  if (idLength === undefined || idLength === 0 || sealed.length < 1 + idLength) {
    throw new DecryptionError('MALFORMED', 'sealed secret is too short');
  }
  return { rootKeyId: sealed.subarray(1, 1 + idLength).toString('utf8'), wrapped: sealed.subarray(1 + idLength) };
}

async function lockMaster(c: pg.PoolClient): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock($1::bigint)', [MASTER_LOCK_KEY]);
}

async function lockProject(c: pg.PoolClient, projectId: string): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [projectId]);
}

export class KeyService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyProvider;
  readonly #audit: AuditService;

  constructor(pool: pg.Pool, keys: KeyProvider, audit: AuditService) {
    this.#pool = pool;
    this.#keys = keys;
    this.#audit = audit;
  }

  async verifyOrInit(): Promise<void> {
    await withTx(this.#pool, async (c) => {
      await lockMaster(c);
      const row = await this.#selectCurrentMaster(c);
      if (row) {
        zeroize(this.#unwrapMaster(row).key);
        return;
      }
      const master = { id: randomUUID(), key: generateKey() };
      try {
        await this.#insertMaster(c, master);
      } finally {
        zeroize(master.key);
      }
      await this.#audit.record({ action: 'master_key.create', result: 'ok', detail: { masterKeyId: master.id } }, c);
    });
  }

  async rotateMasterKey(actor: AuditActor = {}): Promise<{ masterKeyId: string; rewrapped: number }> {
    return withTx(this.#pool, async (c) => {
      await lockMaster(c);
      return this.#rotateLocked(c, actor, 'admin');
    });
  }

  async rotateMasterKeyIfDue(maxAgeDays: number, now: Date = new Date()): Promise<boolean> {
    return withTx(this.#pool, async (c) => {
      await lockMaster(c);
      const { rows } = await c.query<{ created_at: Date }>(
        'SELECT created_at FROM master_keys WHERE retired_at IS NULL',
      );
      if (rows.length === 0) throw new KeyNotFoundError('no current master key; run verifyOrInit first');
      if (now.getTime() - rows[0]!.created_at.getTime() < maxAgeDays * DAY_MS) return false;
      await this.#rotateLocked(c, {}, 'scheduler');
      return true;
    });
  }

  async rewrapMasterKeysWithCurrentRoot(): Promise<number> {
    return withTx(this.#pool, async (c) => {
      await lockMaster(c);
      const root = this.#keys.current();
      const { rows } = await c.query<MasterRow>(
        `SELECT id, root_key_id, wrapped FROM master_keys
          WHERE wrapped IS NOT NULL AND root_key_id <> $1 FOR UPDATE`,
        [root.id],
      );
      for (const row of rows) {
        const master = this.#unwrapMaster(row);
        try {
          await c.query('UPDATE master_keys SET root_key_id = $2, wrapped = $3 WHERE id = $1', [
            master.id,
            root.id,
            wrapKey(root.key, master.key, masterContext(master.id)),
          ]);
        } finally {
          zeroize(master.key);
        }
      }
      return rows.length;
    });
  }

  async createProjectKey(projectId: string, client?: pg.PoolClient): Promise<number> {
    const run = async (c: pg.PoolClient): Promise<number> => {
      // Master lock first: a DEK wrapped under a master that a concurrent rotation is
      // retiring would be stranded. Taking it before the project lock keeps one lock order.
      await lockMaster(c);
      await lockProject(c, projectId);
      const masterRow = await this.#selectCurrentMaster(c);
      if (!masterRow) throw new KeyNotFoundError('no current master key; run verifyOrInit first');
      const master = this.#unwrapMaster(masterRow);
      const dek = generateKey();
      try {
        const { rows } = await c.query<{ next: number }>(
          'SELECT coalesce(max(version), 0) + 1 AS next FROM data_keys WHERE project_id = $1',
          [projectId],
        );
        const version = rows[0]!.next;
        await c.query(`UPDATE data_keys SET status = 'readonly' WHERE project_id = $1 AND status = 'active'`, [
          projectId,
        ]);
        await c.query(
          `INSERT INTO data_keys (project_id, version, master_key_id, wrapped, status)
           VALUES ($1, $2, $3, $4, 'active')`,
          [projectId, version, master.id, wrapKey(master.key, dek, dekContext(projectId, version))],
        );
        return version;
      } finally {
        zeroize(dek);
        zeroize(master.key);
      }
    };
    return client ? run(client) : withTx(this.#pool, run);
  }

  async getProjectKey(projectId: string, version: number): Promise<ProjectKey> {
    const rows = await this.#selectDataKeys('dk.project_id = $1 AND dk.version = $2', [projectId, version]);
    if (rows.length === 0) throw new KeyNotFoundError(`no data key version ${version} for project ${projectId}`);
    return this.#unwrapDataKeys(rows)[0]!;
  }

  async getActiveProjectKey(projectId: string): Promise<ProjectKey> {
    const rows = await this.#selectDataKeys(`dk.project_id = $1 AND dk.status = 'active'`, [projectId]);
    if (rows.length === 0) throw new KeyNotFoundError(`no active data key for project ${projectId}`);
    return this.#unwrapDataKeys(rows)[0]!;
  }

  async getReadableProjectKeys(projectId: string): Promise<ProjectKey[]> {
    const rows = await this.#selectDataKeys(`dk.project_id = $1 AND dk.status IN ('active', 'readonly')`, [
      projectId,
    ]);
    return this.#unwrapDataKeys(rows);
  }

  async destroyProjectKey(projectId: string, version: number): Promise<void> {
    await withTx(this.#pool, async (c) => {
      await lockProject(c, projectId);
      const { rows } = await c.query<{ status: string }>(
        'SELECT status FROM data_keys WHERE project_id = $1 AND version = $2 FOR UPDATE',
        [projectId, version],
      );
      if (rows.length === 0) throw new KeyNotFoundError(`no data key version ${version} for project ${projectId}`);
      if (rows[0]!.status === 'active') throw new KeyActiveError('cannot destroy the active data key version');
      await c.query(
        `UPDATE data_keys SET status = 'destroyed', wrapped = NULL WHERE project_id = $1 AND version = $2`,
        [projectId, version],
      );
    });
  }

  sealSecret(context: string, plaintext: Buffer): Buffer {
    const root = this.#keys.current();
    const id = Buffer.from(root.id, 'utf8');
    return Buffer.concat([Buffer.from([id.length]), id, wrapKey(root.key, plaintext, secretContext(context))]);
  }

  openSecret(context: string, sealed: Buffer): Buffer {
    const { rootKeyId, wrapped } = parseSealed(sealed);
    const root = this.#keys.byId(rootKeyId);
    if (!root) throw new DecryptionError('UNKNOWN_KEY', 'sealed with an unknown root key');
    return unwrapKey(root.key, wrapped, secretContext(context));
  }

  assertSealedRootKeysKnown(sealed: Buffer[]): void {
    const unknown = new Set<string>();
    for (const s of sealed) {
      const { rootKeyId } = parseSealed(s);
      if (!this.#keys.byId(rootKeyId)) unknown.add(rootKeyId);
    }
    if (unknown.size > 0) {
      throw new UnknownRootKeyError(
        `secrets are sealed under unknown root key id(s) ${[...unknown].join(', ')}; ` +
          'keep ROOT_KEY_PREVIOUS set until POST /admin/root-key/rewrap has returned',
      );
    }
  }

  // Returns undefined when the secret is already sealed under the current root key.
  resealSecret(context: string, sealed: Buffer): Buffer | undefined {
    if (parseSealed(sealed).rootKeyId === this.#keys.current().id) return undefined;
    const plaintext = this.openSecret(context, sealed);
    try {
      return this.sealSecret(context, plaintext);
    } finally {
      zeroize(plaintext);
    }
  }

  async #rotateLocked(
    c: pg.PoolClient,
    actor: AuditActor,
    via: 'admin' | 'scheduler',
  ): Promise<{ masterKeyId: string; rewrapped: number }> {
    const oldRow = await this.#selectCurrentMaster(c);
    if (!oldRow) throw new KeyNotFoundError('no current master key; run verifyOrInit first');
    const oldMaster = this.#unwrapMaster(oldRow);
    const newMaster = { id: randomUUID(), key: generateKey() };
    try {
      // The one-current-master unique index is not deferrable: retire before inserting.
      await c.query('UPDATE master_keys SET retired_at = now(), wrapped = NULL WHERE id = $1', [oldMaster.id]);
      await this.#insertMaster(c, newMaster);

      const { rows } = await c.query<{ project_id: string; version: number; master_key_id: string; wrapped: Buffer }>(
        `SELECT project_id, version, master_key_id, wrapped FROM data_keys
          WHERE status <> 'destroyed' FOR UPDATE`,
      );
      for (const row of rows) {
        if (row.master_key_id !== oldMaster.id) {
          throw new Error(`data key ${row.project_id}:${row.version} is not wrapped by the current master key`);
        }
        const context = dekContext(row.project_id, row.version);
        const dek = unwrapKey(oldMaster.key, row.wrapped, context);
        try {
          await c.query(
            'UPDATE data_keys SET master_key_id = $3, wrapped = $4 WHERE project_id = $1 AND version = $2',
            [row.project_id, row.version, newMaster.id, wrapKey(newMaster.key, dek, context)],
          );
        } finally {
          zeroize(dek);
        }
      }
      const result = { masterKeyId: newMaster.id, rewrapped: rows.length };
      await this.#audit.record({ ...actor, action: 'master_key.rotate', result: 'ok', detail: { ...result, via } }, c);
      return result;
    } finally {
      zeroize(oldMaster.key);
      zeroize(newMaster.key);
    }
  }

  async #selectCurrentMaster(c: pg.PoolClient): Promise<MasterRow | undefined> {
    const { rows } = await c.query<MasterRow>(
      'SELECT id, root_key_id, wrapped FROM master_keys WHERE retired_at IS NULL',
    );
    return rows[0];
  }

  async #insertMaster(c: pg.PoolClient, master: MasterKey): Promise<void> {
    const root = this.#keys.current();
    await c.query('INSERT INTO master_keys (id, root_key_id, wrapped) VALUES ($1, $2, $3)', [
      master.id,
      root.id,
      wrapKey(root.key, master.key, masterContext(master.id)),
    ]);
  }

  #unwrapMaster(row: Pick<MasterRow, 'id' | 'root_key_id' | 'wrapped'>): MasterKey {
    if (!row.wrapped) throw new Error(`master key ${row.id} is retired`);
    const root = this.#keys.byId(row.root_key_id);
    if (!root) {
      throw new RootKeyMismatchError(`master key ${row.id} is wrapped by unknown root key ${row.root_key_id}`);
    }
    try {
      return { id: row.id, key: unwrapKey(root.key, row.wrapped, masterContext(row.id)) };
    } catch (err) {
      if (err instanceof DecryptionError) {
        throw new RootKeyMismatchError(`master key ${row.id} cannot be unwrapped with root key ${root.id}`);
      }
      throw err;
    }
  }

  async #selectDataKeys(where: string, params: unknown[]): Promise<DataKeyRow[]> {
    const { rows } = await this.#pool.query<DataKeyRow>(
      `SELECT dk.project_id, dk.version, dk.status, dk.wrapped, dk.master_key_id,
              mk.root_key_id AS master_root_key_id, mk.wrapped AS master_wrapped
         FROM data_keys dk LEFT JOIN master_keys mk ON mk.id = dk.master_key_id
        WHERE ${where}
        ORDER BY dk.version`,
      params,
    );
    return rows;
  }

  #unwrapDataKeys(rows: DataKeyRow[]): ProjectKey[] {
    const masters = new Map<string, MasterKey>();
    const keys: ProjectKey[] = [];
    try {
      for (const row of rows) {
        if (row.status === 'destroyed') {
          throw new KeyDestroyedError(`data key version ${row.version} of project ${row.project_id} is destroyed`);
        }
        if (!row.wrapped || !row.master_key_id || !row.master_root_key_id) {
          throw new Error(`data key ${row.project_id}:${row.version} has no usable master key`);
        }
        let master = masters.get(row.master_key_id);
        if (!master) {
          master = this.#unwrapMaster({
            id: row.master_key_id,
            root_key_id: row.master_root_key_id,
            wrapped: row.master_wrapped,
          });
          masters.set(master.id, master);
        }
        const key = unwrapKey(master.key, row.wrapped, dekContext(row.project_id, row.version));
        keys.push({ version: row.version, key, status: row.status });
      }
      return keys;
    } catch (err) {
      for (const k of keys) zeroize(k.key);
      throw err;
    } finally {
      for (const master of masters.values()) zeroize(master.key);
    }
  }
}
