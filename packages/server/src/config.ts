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
  trustProxy: boolean;
  loginRateLimitPerMin: number;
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

const envSchema = z.object({
  DATABASE_URL: z.string({ message: 'is required' }).min(1, 'is required'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: positiveInt(8080, 65535),
  ACCESS_TOKEN_TTL_SEC: positiveInt(900),
  REFRESH_TOKEN_TTL_SEC: positiveInt(28800),
  BUILD_TOKEN_TTL_SEC: positiveInt(300),
  MASTER_KEY_ROTATION_DAYS: positiveInt(7),
  REQUIRE_HTTPS: bool(false),
  TRUST_PROXY: bool(true),
  LOGIN_RATE_LIMIT_PER_MIN: positiveInt(10),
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
  };
}
