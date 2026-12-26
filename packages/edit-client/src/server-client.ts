export class InvalidServerUrlError extends Error {
  constructor() {
    super('server URL must use https:// (http:// only for 127.0.0.1, localhost or [::1])');
    this.name = 'InvalidServerUrlError';
  }
}

// Messages carry only the method name and the status: never URLs, tokens, keys, passwords or OTPs.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(method: string, status: number, code: string, retryAfterSec?: number) {
    super(`${method} failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

export class NetworkError extends Error {
  constructor(method: string) {
    super(`${method} failed: server unreachable or timed out`);
    this.name = 'NetworkError';
  }
}

export interface IssuedSession {
  token: string;
  expiresAt: string;
  expiresInSec: number;
  dek: { version: number; key: Buffer };
  nameKey: Buffer;
}

export interface HeartbeatStatus {
  expiresAt: string;
  expiresInSec: number;
  activeVersion: number;
  rekeyRequired: boolean;
}

export interface RekeyLease {
  expiresAt: string;
  expiresInSec: number;
  activeVersion: number;
}

export interface LoginTokens {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
}

/** What a build token unlocks (M3-A): 'run' redeems to artifact keys only, never a data key. */
export type BuildTokenPurpose = 'build' | 'run';

export interface KeyVersion {
  version: number;
  key: Buffer;
  status: 'active' | 'readonly';
}

export type RedeemedBuildToken =
  | { purpose: 'build'; projectId: string; nameKey: Buffer; keys: KeyVersion[] }
  | { purpose: 'run'; projectId: string; artifactKeys: KeyVersion[] };

/** What a deploy credential unlocks (M14): artifact keys only, like a run token. */
export interface RedeemedDeployCredential {
  projectId: string;
  artifactKeys: KeyVersion[];
  expiresAt: string;
  expiresInSec: number;
}

export interface DeployCredentialInfo {
  projectId: string;
  expiresAt: string;
  expiresInSec: number;
}

/** The x-schrodinger-client label the server records in the audit log. */
export type ClientLabel = 'extension' | 'cli' | 'container';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const KEY_BYTES = 32;
const DEFAULT_TIMEOUT_MS = 10_000;

type Json = Record<string, unknown>;

interface RequestSpec {
  name: string;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  bearer?: string;
  body?: Json;
}

interface Reply {
  body: Json;
  bad: () => ApiError;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export class ServerClient {
  readonly baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #client: ClientLabel;

  constructor(baseUrl: string, opts: { timeoutMs?: number; fetch?: typeof fetch; client?: ClientLabel } = {}) {
    this.baseUrl = ServerClient.normalizeBaseUrl(baseUrl);
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = opts.fetch ?? fetch;
    this.#client = opts.client ?? 'extension';
  }

  static normalizeBaseUrl(input: string): string {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new InvalidServerUrlError();
    }
    const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
    if (!allowed || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw new InvalidServerUrlError();
    }
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  }

  async login(email: string, password: string, totp: string): Promise<LoginTokens> {
    const { body, bad } = await this.#request({
      name: 'login',
      method: 'POST',
      path: '/auth/login',
      body: { email, password, totp },
    });
    return decodeLoginTokens(body, bad);
  }

  /** Rotates the refresh token. The family's expiry stays the one login set. */
  async refresh(refreshToken: string): Promise<LoginTokens> {
    const { body, bad } = await this.#request({ name: 'refresh', method: 'POST', path: '/auth/refresh', body: { refreshToken } });
    return decodeLoginTokens(body, bad);
  }

  /** The reply also carries the email; it is dropped so it is never held or logged. */
  async me(accessToken: string): Promise<{ id: string; role: string }> {
    const { body, bad } = await this.#request({ name: 'me', method: 'GET', path: '/me', bearer: accessToken });
    if (!isString(body.id) || !isString(body.role)) throw bad();
    return { id: body.id, role: body.role };
  }

  async issueBuildToken(
    accessToken: string,
    projectId: string,
    purpose: BuildTokenPurpose,
  ): Promise<{ token: string; expiresAt: string }> {
    const { body, bad } = await this.#request({
      name: 'issueBuildToken',
      method: 'POST',
      path: `/projects/${encodeURIComponent(projectId)}/build-tokens`,
      bearer: accessToken,
      body: { purpose },
    });
    if (!isString(body.token) || !isString(body.expiresAt)) throw bad();
    return { token: body.token, expiresAt: body.expiresAt };
  }

  async redeemBuildToken(token: string): Promise<RedeemedBuildToken> {
    const { body, bad } = await this.#request({ name: 'redeemBuildToken', method: 'POST', path: '/build-tokens/redeem', body: { token } });
    if (!isString(body.projectId)) throw bad();
    if (body.purpose === 'run') {
      return { purpose: 'run', projectId: body.projectId, artifactKeys: decodeKeyVersions(body.artifactKeys, bad) };
    }
    if (body.purpose !== 'build') throw bad();
    const keys = decodeKeyVersions(body.keys, bad);
    try {
      return { purpose: 'build', projectId: body.projectId, nameKey: decodeKey(body.nameKey, bad), keys };
    } catch (err) {
      for (const k of keys) k.key.fill(0);
      throw err;
    }
  }

  async redeemDeployCredential(secret: string): Promise<RedeemedDeployCredential> {
    const { body, bad } = await this.#request({
      name: 'redeemDeployCredential',
      method: 'POST',
      path: '/deploy-credentials/current/redeem',
      bearer: secret,
    });
    const { projectId, purpose, expiresAt, expiresInSec } = body;
    if (purpose !== 'run' || !isString(projectId) || !isString(expiresAt) || !isCount(expiresInSec)) throw bad();
    return { projectId, artifactKeys: decodeKeyVersions(body.artifactKeys, bad), expiresAt, expiresInSec };
  }

  async deployCredentialStatus(secret: string): Promise<DeployCredentialInfo> {
    const { body, bad } = await this.#request({
      name: 'deployCredentialStatus',
      method: 'GET',
      path: '/deploy-credentials/current',
      bearer: secret,
    });
    const { projectId, expiresAt, expiresInSec } = body;
    if (!isString(projectId) || !isString(expiresAt) || !isCount(expiresInSec)) throw bad();
    return { projectId, expiresAt, expiresInSec };
  }

  async logout(refreshToken: string): Promise<void> {
    await this.#request({ name: 'logout', method: 'POST', path: '/auth/logout', body: { refreshToken } });
  }

  async issueEditSession(accessToken: string, projectId: string, cloneId: string): Promise<IssuedSession> {
    const { body, bad } = await this.#request({
      name: 'issueEditSession',
      method: 'POST',
      path: `/projects/${encodeURIComponent(projectId)}/edit-sessions`,
      bearer: accessToken,
      body: { cloneId },
    });
    if (!isString(body.token) || !isString(body.expiresAt) || !isCount(body.expiresInSec)) throw bad();
    const { dek, nameKey } = decodeKeySet(body, bad);
    return { token: body.token, expiresAt: body.expiresAt, expiresInSec: body.expiresInSec, dek, nameKey };
  }

  async heartbeat(token: string): Promise<HeartbeatStatus> {
    const { body, bad } = await this.#request({
      name: 'heartbeat',
      method: 'POST',
      path: '/edit-sessions/current/heartbeat',
      bearer: token,
    });
    const { expiresAt, expiresInSec, activeVersion, rekeyRequired } = body;
    if (!isString(expiresAt) || !isCount(expiresInSec) || !isCount(activeVersion) || typeof rekeyRequired !== 'boolean') {
      throw bad();
    }
    return { expiresAt, expiresInSec, activeVersion, rekeyRequired };
  }

  async currentKeys(token: string): Promise<{ dek: { version: number; key: Buffer }; nameKey: Buffer }> {
    const { body, bad } = await this.#request({
      name: 'currentKeys',
      method: 'GET',
      path: '/edit-sessions/current/keys',
      bearer: token,
    });
    return decodeKeySet(body, bad);
  }

  async keyVersion(token: string, version: number): Promise<{ version: number; key: Buffer; status: string }> {
    if (!Number.isInteger(version) || version < 1) throw new RangeError('key version must be a positive integer');
    const { body, bad } = await this.#request({
      name: 'keyVersion',
      method: 'GET',
      path: `/edit-sessions/current/keys/${version}`,
      bearer: token,
    });
    if (!isCount(body.version) || !isString(body.status)) throw bad();
    return { version: body.version, key: decodeKey(body.key, bad), status: body.status };
  }

  async acquireRekeyLease(token: string): Promise<RekeyLease> {
    const { body, bad } = await this.#request({
      name: 'acquireRekeyLease',
      method: 'POST',
      path: '/edit-sessions/current/rekey-lease',
      bearer: token,
    });
    const { expiresAt, expiresInSec, activeVersion } = body;
    if (!isString(expiresAt) || !isCount(expiresInSec) || !isCount(activeVersion)) throw bad();
    return { expiresAt, expiresInSec, activeVersion };
  }

  async releaseRekeyLease(token: string): Promise<void> {
    await this.#request({
      name: 'releaseRekeyLease',
      method: 'DELETE',
      path: '/edit-sessions/current/rekey-lease',
      bearer: token,
    });
  }

  async completeRekey(token: string, version: number): Promise<void> {
    if (!Number.isInteger(version) || version < 1) throw new RangeError('key version must be a positive integer');
    await this.#request({
      name: 'completeRekey',
      method: 'POST',
      path: '/edit-sessions/current/rekey-complete',
      bearer: token,
      body: { version },
    });
  }

  async endEditSession(token: string): Promise<void> {
    await this.#request({ name: 'endEditSession', method: 'DELETE', path: '/edit-sessions/current', bearer: token });
  }

  async #request(spec: RequestSpec): Promise<Reply> {
    const headers: Record<string, string> = { 'x-schrodinger-client': this.#client };
    if (spec.bearer !== undefined) headers.authorization = `Bearer ${spec.bearer}`;
    // Fastify rejects an empty body sent as application/json, so the header goes only with a body.
    if (spec.body !== undefined) headers['content-type'] = 'application/json';

    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(this.baseUrl + spec.path, {
        method: spec.method,
        headers,
        ...(spec.body !== undefined && { body: JSON.stringify(spec.body) }),
        // A followed redirect would resend credentials to a URL that normalizeBaseUrl never checked.
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await res.text();
    } catch {
      throw new NetworkError(spec.name);
    }

    let parsed: unknown;
    try {
      parsed = text === '' ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      const error = isObject(parsed) ? parsed.error : undefined;
      const code = isString(error) && ERROR_CODE.test(error) ? error : `HTTP_${res.status}`;
      throw new ApiError(spec.name, res.status, code, parseRetryAfter(res.headers.get('retry-after')));
    }
    const status = res.status;
    const bad = () => new ApiError(spec.name, status, 'BAD_RESPONSE');
    if (status === 204) return { body: {}, bad };
    if (!isObject(parsed)) throw bad();
    return { body: parsed, bad };
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  return header !== null && /^\d{1,9}$/.test(header.trim()) ? Number(header.trim()) : undefined;
}

function decodeKey(value: unknown, bad: () => ApiError): Buffer {
  if (!isString(value)) throw bad();
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES) {
    key.fill(0);
    throw bad();
  }
  return key;
}

function decodeLoginTokens(body: Json, bad: () => ApiError): LoginTokens {
  const { accessToken, accessExpiresAt, refreshToken, refreshExpiresAt } = body;
  if (!isString(accessToken) || !isString(accessExpiresAt) || !isString(refreshToken) || !isString(refreshExpiresAt)) {
    throw bad();
  }
  return { accessToken, accessExpiresAt, refreshToken, refreshExpiresAt };
}

/** A non-empty list of { version, key, status }; on any bad entry the keys decoded so far are zeroed. */
function decodeKeyVersions(value: unknown, bad: () => ApiError): KeyVersion[] {
  if (!Array.isArray(value) || value.length === 0) throw bad();
  const out: KeyVersion[] = [];
  try {
    for (const entry of value) {
      if (!isObject(entry) || !isCount(entry.version) || (entry.status !== 'active' && entry.status !== 'readonly')) {
        throw bad();
      }
      out.push({ version: entry.version, key: decodeKey(entry.key, bad), status: entry.status });
    }
    return out;
  } catch (err) {
    for (const k of out) k.key.fill(0);
    throw err;
  }
}

function decodeKeySet(body: Json, bad: () => ApiError): { dek: { version: number; key: Buffer }; nameKey: Buffer } {
  const dek = body.dek;
  if (!isObject(dek) || !isCount(dek.version)) throw bad();
  const dekKey = decodeKey(dek.key, bad);
  try {
    return { dek: { version: dek.version, key: dekKey }, nameKey: decodeKey(body.nameKey, bad) };
  } catch (err) {
    dekKey.fill(0);
    throw err;
  }
}
