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

export interface RedeemedKey {
  version: number;
  key: Buffer;
  status: string;
}

export interface RedeemedBuildToken {
  projectId: string;
  nameKey: Buffer;
  keys: RedeemedKey[];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
  client?: 'extension' | 'container';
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

  constructor(baseUrl: string, opts: { timeoutMs?: number; fetch?: typeof fetch } = {}) {
    this.baseUrl = ServerClient.normalizeBaseUrl(baseUrl);
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = opts.fetch ?? fetch;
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

  async login(email: string, password: string, totp: string): Promise<{ accessToken: string; refreshToken: string }> {
    const { body, bad } = await this.#request({
      name: 'login',
      method: 'POST',
      path: '/auth/login',
      body: { email, password, totp },
    });
    if (!isString(body.accessToken) || !isString(body.refreshToken)) throw bad();
    return { accessToken: body.accessToken, refreshToken: body.refreshToken };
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

  /** Exchanges a one-time build token. The caller zeroes every returned key buffer. */
  async redeemBuildToken(token: string): Promise<RedeemedBuildToken> {
    if (token.length < 1 || token.length > 256) throw new RangeError('build token must be 1 to 256 characters');
    const { body, bad } = await this.#request({
      name: 'redeemBuildToken',
      method: 'POST',
      path: '/build-tokens/redeem',
      body: { token },
      client: 'container',
    });
    if (!isString(body.projectId) || !UUID.test(body.projectId) || !Array.isArray(body.keys)) throw bad();
    const keys: RedeemedKey[] = [];
    let nameKey: Buffer | undefined;
    try {
      nameKey = decodeKey(body.nameKey, bad);
      for (const item of body.keys) {
        if (!isObject(item) || !isCount(item.version) || item.version < 1 || !isString(item.status) || !/^[a-z_]{1,32}$/.test(item.status)) {
          throw bad();
        }
        keys.push({ version: item.version, key: decodeKey(item.key, bad), status: item.status });
      }
      return { projectId: body.projectId, nameKey, keys };
    } catch (err) {
      if (nameKey) nameKey.fill(0);
      for (const k of keys) k.key.fill(0);
      throw err;
    }
  }

  async #request(spec: RequestSpec): Promise<Reply> {
    const headers: Record<string, string> = { 'x-schrodinger-client': spec.client ?? 'extension' };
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
