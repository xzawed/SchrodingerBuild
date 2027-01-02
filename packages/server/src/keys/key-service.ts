import { randomUUID } from 'node:crypto';
import { DecryptionError, deriveArtifactKey, generateKey, unwrapKey, wrapKey, zeroize } from '@sbuild/crypto';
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

/** Files may still be on the version to destroy: the project's re-encryption is not reported complete. */
export class RekeyRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RekeyRequiredError';
  }
}

export interface ProjectKey {
  version: number;
  key: Buffer;
  status: 'active' | 'readonly';
}

/** A key derived from one data key version: it opens sealed artifacts, never repository files. */
export interface ArtifactKey {
  version: number;
  key: Buffer;
  status: 'active' | 'readonly';
}

// Outside the int4 range of hashtext(), so it never collides with a per-project lock.
const MASTER_LOCK_KEY = 0x73626d6173746572n.toString();
const DAY_MS = 24 * 60 * 60 * 1000;

const masterContext = (masterKeyId: string): string => `master:${masterKeyId}`;
const dekContext = (projectId: string, version: number): string => `dek:${projectId}:${version}`;
const nameContext = (projectId: string): string => `name:${projectId}`;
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

export interface SealedSecret {
  context: string;
  sealed: Buffer;
}

/** Undefined when the value is too short to name its root key. */
function splitSealed(sealed: Buffer): { rootKeyId: string; wrapped: Buffer } | undefined {
  const idLength = sealed[0];
  if (idLength === undefined || idLength === 0 || sealed.length < 1 + idLength) return undefined;
  return { rootKeyId: sealed.subarray(1, 1 + idLength).toString('utf8'), wrapped: sealed.subarray(1 + idLength) };
}

function parseSealed(sealed: Buffer): { rootKeyId: string; wrapped: Buffer } {
  const parts = splitSealed(sealed);
  if (!parts) throw new DecryptionError('MALFORMED', 'sealed secret is too short');
  return parts;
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
  /** Ids of the root keys that have opened something in the checks at start. */
  readonly #provenRootKeys = new Set<string>();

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
        this.#provenRootKeys.add(row.root_key_id);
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

  async rewrapMasterKeysWithCurrentRoot(actor: AuditActor = {}): Promise<number> {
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
      await this.#audit.record(
        { ...actor, action: 'root_key.rewrap', result: 'ok', detail: { rewrapped: rows.length } },
        c,
      );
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

  // The name key never changes with the DEK: file names in existing history must stay decryptable.
  async createNameKey(projectId: string, c: pg.PoolClient): Promise<void> {
    // Master lock for the same reason as createProjectKey; re-taking it is harmless.
    await lockMaster(c);
    const master = await this.#currentMasterKey(c);
    try {
      await this.#insertNameKey(c, master, projectId);
    } finally {
      zeroize(master.key);
    }
  }

  async getNameKey(projectId: string): Promise<Buffer> {
    const { rows } = await this.#pool.query<{
      master_key_id: string;
      wrapped: Buffer;
      master_root_key_id: string;
      master_wrapped: Buffer | null;
    }>(
      `SELECT nk.master_key_id, nk.wrapped, mk.root_key_id AS master_root_key_id, mk.wrapped AS master_wrapped
         FROM project_name_keys nk JOIN master_keys mk ON mk.id = nk.master_key_id
        WHERE nk.project_id = $1`,
      [projectId],
    );
    if (rows.length === 0) throw new KeyNotFoundError(`no name key for project ${projectId}`);
    const row = rows[0]!;
    const master = this.#unwrapMaster({
      id: row.master_key_id,
      root_key_id: row.master_root_key_id,
      wrapped: row.master_wrapped,
    });
    try {
      return unwrapKey(master.key, row.wrapped, nameContext(projectId));
    } finally {
      zeroize(master.key);
    }
  }

  async ensureNameKeys(): Promise<number> {
    return withTx(this.#pool, async (c) => {
      await lockMaster(c);
      const { rows } = await c.query<{ id: string }>(
        `SELECT p.id FROM projects p
          WHERE NOT EXISTS (SELECT 1 FROM project_name_keys nk WHERE nk.project_id = p.id)
          ORDER BY p.id`,
      );
      if (rows.length === 0) return 0;
      const master = await this.#currentMasterKey(c);
      let created = 0;
      try {
        for (const row of rows) created += await this.#insertNameKey(c, master, row.id);
      } finally {
        zeroize(master.key);
      }
      return created;
    });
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

  /** The artifact keys of every readable version. The data keys are zeroized here, the returned keys by the caller. */
  async getReadableArtifactKeys(projectId: string): Promise<ArtifactKey[]> {
    const dataKeys = await this.getReadableProjectKeys(projectId);
    try {
      return dataKeys.map((k) => ({ version: k.version, key: deriveArtifactKey(k.key), status: k.status }));
    } finally {
      for (const k of dataKeys) zeroize(k.key);
    }
  }

  // Lock order: the project's advisory lock, the data_keys row, then the projects row, as in a key
  // rotation. The others that lock the projects row (a rekey lease or completion, a new deploy
  // credential) hold it without the advisory lock, but only read data_keys, so none of them waits for
  // a lock held here. FOR SHARE waits for a completion in flight and then reads the flag it left.
  // `force` overrides the re-encryption check only, never the one for the active version. A refusal
  // commits its audit row before it is thrown.
  async destroyProjectKey(
    projectId: string,
    version: number,
    actor: AuditActor = {},
    opts: { force?: boolean } = {},
  ): Promise<void> {
    const refusal = await withTx(this.#pool, async (c): Promise<Error | undefined> => {
      const record = (result: 'ok' | 'denied', detail: Record<string, unknown> = {}) =>
        this.#audit.record({ ...actor, projectId, action: 'dek.destroy', result, detail: { version, ...detail } }, c);

      await lockProject(c, projectId);
      const { rows } = await c.query<{ status: string }>(
        'SELECT status FROM data_keys WHERE project_id = $1 AND version = $2 FOR UPDATE',
        [projectId, version],
      );
      if (rows.length === 0) throw new KeyNotFoundError(`no data key version ${version} for project ${projectId}`);
      if (rows[0]!.status === 'active') {
        await record('denied', { reason: 'active' });
        return new KeyActiveError('cannot destroy the active data key version');
      }
      if (rows[0]!.status === 'destroyed') return undefined;

      const { rows: projects } = await c.query<{ rekey_required: boolean }>(
        'SELECT rekey_required FROM projects WHERE id = $1 FOR SHARE',
        [projectId],
      );
      const rekeyRequired = projects[0]!.rekey_required;
      if (rekeyRequired && !opts.force) {
        await record('denied', { reason: 'rekey_required' });
        return new RekeyRequiredError(`project ${projectId} is not re-encrypted yet`);
      }
      await c.query(
        `UPDATE data_keys SET status = 'destroyed', wrapped = NULL WHERE project_id = $1 AND version = $2`,
        [projectId, version],
      );
      await record('ok', { ...(rekeyRequired && { forced: true }) });
      return undefined;
    });
    if (refusal) throw refusal;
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

  /**
   * Run at start, after verifyOrInit: refuses root keys that cannot open the sealed secrets, be it an id that
   * is not configured or a configured id with another key. One value that opens proves a root key, and the
   * master key counts as one. So a damaged secret does not stop the start as long as its root key is known to
   * be right: the account it belongs to can only be repaired with a server that starts.
   */
  assertSealedSecretsOpen(secrets: SealedSecret[]): void {
    const unknown = new Set<string>();
    const byRootKey = new Map<string, SealedSecret[]>();
    for (const secret of secrets) {
      const rootKeyId = splitSealed(secret.sealed)?.rootKeyId;
      // A damaged value like any other, and it says nothing about a key.
      if (rootKeyId === undefined) continue;
      if (!this.#keys.byId(rootKeyId)) unknown.add(rootKeyId);
      const same = byRootKey.get(rootKeyId);
      if (same) same.push(secret);
      else byRootKey.set(rootKeyId, [secret]);
    }
    if (unknown.size > 0) {
      throw new UnknownRootKeyError(
        `secrets are sealed under unknown root key id(s) ${[...unknown].join(', ')}; ` +
          'keep ROOT_KEY_PREVIOUS set until POST /admin/root-key/rewrap has returned',
      );
    }
    for (const [rootKeyId, sealed] of byRootKey) {
      if (this.#provenRootKeys.has(rootKeyId)) continue;
      if (!sealed.some((secret) => this.#opens(secret))) {
        const variable = rootKeyId === this.#keys.current().id ? 'ROOT_KEY' : 'ROOT_KEY_PREVIOUS';
        throw new RootKeyMismatchError(
          `no secret sealed with root key ${rootKeyId} opens with the key given for that id; ` +
            `check ${variable} or ${variable}_FILE`,
        );
      }
      this.#provenRootKeys.add(rootKeyId);
    }
  }

  #opens({ context, sealed }: SealedSecret): boolean {
    try {
      zeroize(this.openSecret(context, sealed));
      return true;
    } catch (err) {
      if (err instanceof DecryptionError) return false;
      throw err;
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

      const { rows: nameRows } = await c.query<{ project_id: string; master_key_id: string; wrapped: Buffer }>(
        'SELECT project_id, master_key_id, wrapped FROM project_name_keys FOR UPDATE',
      );
      for (const row of nameRows) {
        if (row.master_key_id !== oldMaster.id) {
          throw new Error(`name key of project ${row.project_id} is not wrapped by the current master key`);
        }
        const context = nameContext(row.project_id);
        const nameKey = unwrapKey(oldMaster.key, row.wrapped, context);
        try {
          await c.query('UPDATE project_name_keys SET master_key_id = $2, wrapped = $3 WHERE project_id = $1', [
            row.project_id,
            newMaster.id,
            wrapKey(newMaster.key, nameKey, context),
          ]);
        } finally {
          zeroize(nameKey);
        }
      }
      const result = { masterKeyId: newMaster.id, rewrapped: rows.length };
      await this.#audit.record(
        {
          ...actor,
          action: 'master_key.rotate',
          result: 'ok',
          detail: { ...result, nameKeysRewrapped: nameRows.length, via },
        },
        c,
      );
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

  async #currentMasterKey(c: pg.PoolClient): Promise<MasterKey> {
    const row = await this.#selectCurrentMaster(c);
    if (!row) throw new KeyNotFoundError('no current master key; run verifyOrInit first');
    return this.#unwrapMaster(row);
  }

  async #insertNameKey(c: pg.PoolClient, master: MasterKey, projectId: string): Promise<number> {
    const nameKey = generateKey();
    try {
      const { rowCount } = await c.query(
        `INSERT INTO project_name_keys (project_id, master_key_id, wrapped) VALUES ($1, $2, $3)
         ON CONFLICT (project_id) DO NOTHING`,
        [projectId, master.id, wrapKey(master.key, nameKey, nameContext(projectId))],
      );
      return rowCount ?? 0;
    } finally {
      zeroize(nameKey);
    }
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
