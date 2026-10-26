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
      trustProxy: false,
      loginRateLimitPerMin: 10,
      tokenRateLimitPerMin: 60,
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
      TRUST_PROXY: 'true',
      LOGIN_RATE_LIMIT_PER_MIN: '5',
      TOKEN_RATE_LIMIT_PER_MIN: '20',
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
      trustProxy: true,
      loginRateLimitPerMin: 5,
      tokenRateLimitPerMin: 20,
    });
  });

  test('rejects a non-positive TOKEN_RATE_LIMIT_PER_MIN naming the variable', () => {
    for (const TOKEN_RATE_LIMIT_PER_MIN of ['0', '-1', 'abc', '']) {
      expect(() => loadConfig({ DATABASE_URL: 'postgres://x', TOKEN_RATE_LIMIT_PER_MIN })).toThrow(
        /TOKEN_RATE_LIMIT_PER_MIN/,
      );
    }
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

  test('TRUST_PROXY accepts booleans, a hop count, or a list of IPs/CIDRs', () => {
    const trustProxy = (TRUST_PROXY?: string) => loadConfig({ DATABASE_URL: 'postgres://x', TRUST_PROXY }).trustProxy;
    expect(trustProxy()).toBe(false);
    expect(trustProxy('false')).toBe(false);
    expect(trustProxy('true')).toBe(true);
    expect(trustProxy('0')).toBe(0);
    expect(trustProxy('1')).toBe(1);
    expect(trustProxy('10.0.0.0/8,127.0.0.1')).toEqual(['10.0.0.0/8', '127.0.0.1']);
    expect(trustProxy(' 10.0.0.0/8 , ::1, fd00::/8 ')).toEqual(['10.0.0.0/8', '::1', 'fd00::/8']);
  });

  test('rejects invalid TRUST_PROXY naming the variable', () => {
    for (const TRUST_PROXY of ['-1', 'abc', '1.5', '', '10.0.0.0/33', '10.0.0.1,', '10.0.0.0/8/1', 'yes']) {
      expect(() => loadConfig({ DATABASE_URL: 'postgres://x', TRUST_PROXY })).toThrow(/TRUST_PROXY/);
    }
  });
});
