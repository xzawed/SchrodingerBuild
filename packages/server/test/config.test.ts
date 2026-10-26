import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  test('applies defaults', () => {
    expect(loadConfig({ DATABASE_URL: 'postgres://x' })).toEqual({
      databaseUrl: 'postgres://x',
      host: '0.0.0.0',
      port: 8080,
      accessTokenTtlSec: 900,
      refreshTokenTtlSec: 28800,
      buildTokenTtlSec: 300,
      masterKeyRotationDays: 7,
      requireHttps: false,
      trustProxy: true,
      loginRateLimitPerMin: 10,
    });
  });

  test('reads overrides from env', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://x',
      HOST: '127.0.0.1',
      PORT: '9000',
      ACCESS_TOKEN_TTL_SEC: '60',
      REFRESH_TOKEN_TTL_SEC: '120',
      BUILD_TOKEN_TTL_SEC: '30',
      MASTER_KEY_ROTATION_DAYS: '14',
      REQUIRE_HTTPS: 'true',
      TRUST_PROXY: 'false',
      LOGIN_RATE_LIMIT_PER_MIN: '5',
    });
    expect(config).toEqual({
      databaseUrl: 'postgres://x',
      host: '127.0.0.1',
      port: 9000,
      accessTokenTtlSec: 60,
      refreshTokenTtlSec: 120,
      buildTokenTtlSec: 30,
      masterKeyRotationDays: 14,
      requireHttps: true,
      trustProxy: false,
      loginRateLimitPerMin: 5,
    });
  });

  test('rejects missing DATABASE_URL naming the variable', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  test('rejects non-numeric PORT naming the variable', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', PORT: 'abc' })).toThrow(/PORT/);
  });

  test('rejects non-boolean REQUIRE_HTTPS naming the variable', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', REQUIRE_HTTPS: 'yes' })).toThrow(/REQUIRE_HTTPS/);
  });
});
