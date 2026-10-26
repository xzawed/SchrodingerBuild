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
}

const positiveInt = (def: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .regex(/^\d+$/, 'must be a positive integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(max))
    .prefault(String(def));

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
});

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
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
  };
}
