import { isIP } from 'node:net';
import { z } from 'zod';

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  buildTokenTtlSec: number;
  masterKeyRotationDays: number;
  requireHttps: boolean;
  trustProxy: boolean | number | string[];
  loginRateLimitPerMin: number;
  tokenRateLimitPerMin: number;
  mailTransport: 'smtp' | 'log';
  smtp: { host: string; port: number; secure: boolean; requireTls: boolean; user?: string; password?: string } | undefined;
  mailFrom: string;
  publicBaseUrl: string;
  linkTtlHours: number;
  unlockLinkTtlMin: number;
  unlockWindowMin: number;
  lockTotpThreshold: number;
  lockPasswordThreshold: number;
  editSessionTtlSec: number;
  editSessionLoginMaxAgeSec: number;
  editSessionRateLimitPerMin: number;
  deployCredentialRateLimitPerMin: number;
  rekeyLeaseSec: number;
  /** undefined: audit rows are never deleted. */
  auditRetentionDays: number | undefined;
}

const positiveIntUpTo = (max: number) =>
  z
    .string()
    .regex(/^\d+$/, 'must be a positive integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(max));

const positiveInt = (def: number, max = Number.MAX_SAFE_INTEGER) => positiveIntUpTo(max).prefault(String(def));

const bool = (def: boolean) =>
  z
    .enum(['true', 'false'], { message: 'must be "true" or "false"' })
    .transform((v) => v === 'true')
    .prefault(def ? 'true' : 'false');

function isIpOrCidr(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

const trustProxy = z
  .string()
  .prefault('false')
  .transform((raw, ctx): Config['trustProxy'] => {
    const v = raw.trim();
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^\d+$/.test(v) && Number.isSafeInteger(Number(v))) return Number(v);
    const entries = v.split(',').map((e) => e.trim());
    if (v !== '' && entries.every(isIpOrCidr)) return entries;
    ctx.addIssue({
      code: 'custom',
      message: 'must be "true", "false", a non-negative hop count, or a comma-separated list of IPs/CIDRs',
    });
    return z.NEVER;
  });

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1']);

// Links in mail are built as `${publicBaseUrl}/links/<token>`, so the base must not carry a query or fragment.
const publicBaseUrl = z
  .string({ message: 'is required' })
  .transform((raw, ctx) => {
    const url = URL.parse(raw);
    const ok =
      url !== null &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname))) &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === '';
    if (!ok) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be an https:// URL (http:// only for localhost or 127.0.0.1) without credentials, query or fragment',
      });
      return z.NEVER;
    }
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  });

const optionalNonEmpty = z.string().min(1, 'must not be empty').optional();

const envSchema = z.object({
  DATABASE_URL: z.string({ message: 'is required' }).min(1, 'is required'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: positiveInt(8080, 65535),
  ACCESS_TOKEN_TTL_SEC: positiveInt(900),
  REFRESH_TOKEN_TTL_SEC: positiveInt(28800),
  BUILD_TOKEN_TTL_SEC: positiveInt(300),
  MASTER_KEY_ROTATION_DAYS: positiveInt(7),
  REQUIRE_HTTPS: bool(false),
  TRUST_PROXY: trustProxy,
  LOGIN_RATE_LIMIT_PER_MIN: positiveInt(10),
  TOKEN_RATE_LIMIT_PER_MIN: positiveInt(60),
  MAIL_TRANSPORT: z.enum(['smtp', 'log'], { message: 'must be "smtp" or "log"' }).default('smtp'),
  SMTP_HOST: z.string().trim().min(1, 'must not be blank').optional(),
  SMTP_PORT: positiveInt(587, 65535),
  SMTP_SECURE: bool(false),
  SMTP_REQUIRE_TLS: bool(false),
  SMTP_USER: optionalNonEmpty,
  SMTP_PASSWORD: optionalNonEmpty,
  MAIL_FROM: optionalNonEmpty,
  PUBLIC_BASE_URL: publicBaseUrl,
  LINK_TTL_HOURS: positiveInt(24, 24 * 30),
  UNLOCK_LINK_TTL_MIN: positiveInt(60, 24 * 60),
  UNLOCK_WINDOW_MIN: positiveInt(15, 24 * 60),
  LOCK_TOTP_THRESHOLD: positiveInt(5, 1000),
  LOCK_PASSWORD_THRESHOLD: positiveInt(20, 1000),
  EDIT_SESSION_TTL_SEC: positiveInt(86400),
  EDIT_SESSION_LOGIN_MAX_AGE_SEC: positiveInt(300),
  EDIT_SESSION_RATE_LIMIT_PER_MIN: positiveInt(10),
  DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN: positiveInt(60),
  REKEY_LEASE_SEC: positiveInt(1800, 86400),
  AUDIT_RETENTION_DAYS: positiveIntUpTo(36500).optional(),
});

// Startup must fail without working mail: a locked-out user can only unlock through the mailed link.
// Checked on the raw env so these are reported together with any schema issues.
function mailProblems(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  if ((env.MAIL_TRANSPORT ?? 'smtp') === 'smtp') {
    if (env.SMTP_HOST === undefined) problems.push('SMTP_HOST: is required when MAIL_TRANSPORT=smtp');
    if (env.MAIL_FROM === undefined) problems.push('MAIL_FROM: is required when MAIL_TRANSPORT=smtp');
  }
  if (env.SMTP_USER !== undefined && env.SMTP_PASSWORD === undefined) {
    problems.push('SMTP_PASSWORD: is required when SMTP_USER is set');
  }
  if (env.SMTP_PASSWORD !== undefined && env.SMTP_USER === undefined) {
    problems.push('SMTP_USER: is required when SMTP_PASSWORD is set');
  }
  return problems;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env);
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)),
    ...mailProblems(env),
  ];
  if (!parsed.success || problems.length > 0) {
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    host: e.HOST,
    port: e.PORT,
    accessTokenTtlSec: e.ACCESS_TOKEN_TTL_SEC,
    refreshTokenTtlSec: e.REFRESH_TOKEN_TTL_SEC,
    buildTokenTtlSec: e.BUILD_TOKEN_TTL_SEC,
    masterKeyRotationDays: e.MASTER_KEY_ROTATION_DAYS,
    requireHttps: e.REQUIRE_HTTPS,
    trustProxy: e.TRUST_PROXY,
    loginRateLimitPerMin: e.LOGIN_RATE_LIMIT_PER_MIN,
    tokenRateLimitPerMin: e.TOKEN_RATE_LIMIT_PER_MIN,
    mailTransport: e.MAIL_TRANSPORT,
    smtp:
      e.MAIL_TRANSPORT === 'smtp'
        ? {
            host: e.SMTP_HOST!,
            port: e.SMTP_PORT,
            secure: e.SMTP_SECURE,
            requireTls: e.SMTP_REQUIRE_TLS,
            ...(e.SMTP_USER !== undefined && { user: e.SMTP_USER, password: e.SMTP_PASSWORD! }),
          }
        : undefined,
    // The log transport never uses the sender address.
    mailFrom: e.MAIL_FROM ?? 'sbuild@localhost',
    publicBaseUrl: e.PUBLIC_BASE_URL,
    linkTtlHours: e.LINK_TTL_HOURS,
    unlockLinkTtlMin: e.UNLOCK_LINK_TTL_MIN,
    unlockWindowMin: e.UNLOCK_WINDOW_MIN,
    lockTotpThreshold: e.LOCK_TOTP_THRESHOLD,
    lockPasswordThreshold: e.LOCK_PASSWORD_THRESHOLD,
    editSessionTtlSec: e.EDIT_SESSION_TTL_SEC,
    editSessionLoginMaxAgeSec: e.EDIT_SESSION_LOGIN_MAX_AGE_SEC,
    editSessionRateLimitPerMin: e.EDIT_SESSION_RATE_LIMIT_PER_MIN,
    deployCredentialRateLimitPerMin: e.DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN,
    rekeyLeaseSec: e.REKEY_LEASE_SEC,
    auditRetentionDays: e.AUDIT_RETENTION_DAYS,
  };
}
