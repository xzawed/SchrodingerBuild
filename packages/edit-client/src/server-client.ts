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
    const name = 'login';
    const body = await this.#request({ name, method: 'POST', path: '/auth/login', body: { email, password, totp } });
    if (!isString(body.accessToken) || !isString(body.refreshToken)) throw badResponse(name);
    return { accessToken: body.accessToken, refreshToken: body.refreshToken };
  }

  async logout(refreshToken: string): Promise<void> {
    await this.#request({ name: 'logout', method: 'POST', path: '/auth/logout', body: { refreshToken } });
  }

  async issueEditSession(accessToken: string, projectId: string, cloneId: string): Promise<IssuedSession> {
    const name = 'issueEditSession';
    const body = await this.#request({
      name,
      method: 'POST',
      path: `/projects/${encodeURIComponent(projectId)}/edit-sessions`,
      bearer: accessToken,
      body: { cloneId },
    });
    if (!isString(body.token) || !isString(body.expiresAt) || !isCount(body.expiresInSec)) throw badResponse(name);
    const { dek, nameKey } = decodeKeySet(name, body);
    return { token: body.token, expiresAt: body.expiresAt, expiresInSec: body.expiresInSec, dek, nameKey };
  }

  async heartbeat(token: string): Promise<HeartbeatStatus> {
    const name = 'heartbeat';
    const body = await this.#request({ name, method: 'POST', path: '/edit-sessions/current/heartbeat', bearer: token });
    const { expiresAt, expiresInSec, activeVersion, rekeyRequired } = body;
    if (!isString(expiresAt) || !isCount(expiresInSec) || !isCount(activeVersion) || typeof rekeyRequired !== 'boolean') {
      throw badResponse(name);
    }
    return { expiresAt, expiresInSec, activeVersion, rekeyRequired };
  }

  async currentKeys(token: string): Promise<{ dek: { version: number; key: Buffer }; nameKey: Buffer }> {
    const name = 'currentKeys';
    const body = await this.#request({ name, method: 'GET', path: '/edit-sessions/current/keys', bearer: token });
    return decodeKeySet(name, body);
  }

  async keyVersion(token: string, version: number): Promise<{ version: number; key: Buffer; status: string }> {
    const name = 'keyVersion';
    if (!Number.isInteger(version) || version < 1) throw new RangeError('key version must be a positive integer');
    const body = await this.#request({
      name,
      method: 'GET',
      path: `/edit-sessions/current/keys/${version}`,
      bearer: token,
    });
    if (!isCount(body.version) || !isString(body.status)) throw badResponse(name);
    return { version: body.version, key: decodeKey(name, body.key), status: body.status };
  }

  async endEditSession(token: string): Promise<void> {
    await this.#request({ name: 'endEditSession', method: 'DELETE', path: '/edit-sessions/current', bearer: token });
  }

  async #request(spec: RequestSpec): Promise<Json> {
    const headers: Record<string, string> = { 'x-schrodinger-client': 'extension' };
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
    if (res.status === 204) return {};
    if (!isObject(parsed)) throw badResponse(spec.name, res.status);
    return parsed;
  }
}

function badResponse(method: string, status = 200): ApiError {
  return new ApiError(method, status, 'BAD_RESPONSE');
}

function parseRetryAfter(header: string | null): number | undefined {
  return header !== null && /^\d{1,9}$/.test(header.trim()) ? Number(header.trim()) : undefined;
}

function decodeKey(method: string, value: unknown): Buffer {
  if (!isString(value)) throw badResponse(method);
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES) {
    key.fill(0);
    throw badResponse(method);
  }
  return key;
}

function decodeKeySet(method: string, body: Json): { dek: { version: number; key: Buffer }; nameKey: Buffer } {
  const dek = body.dek;
  if (!isObject(dek) || !isCount(dek.version)) throw badResponse(method);
  const dekKey = decodeKey(method, dek.key);
  try {
    return { dek: { version: dek.version, key: dekKey }, nameKey: decodeKey(method, body.nameKey) };
  } catch (err) {
    dekKey.fill(0);
    throw err;
  }
}
