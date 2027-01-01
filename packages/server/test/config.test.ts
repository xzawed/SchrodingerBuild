import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

// Smallest valid env: the log transport needs no SMTP settings.
const ENV = { DATABASE_URL: 'postgres://x', MAIL_TRANSPORT: 'log', PUBLIC_BASE_URL: 'http://localhost:8080' };
const SMTP_ENV = {
  DATABASE_URL: 'postgres://x',
  SMTP_HOST: 'smtp.example.com',
  MAIL_FROM: 'sbuild@example.com',
  PUBLIC_BASE_URL: 'https://sbuild.example.com',
};

describe('loadConfig', () => {
  test('applies defaults', () => {
    expect(loadConfig(SMTP_ENV)).toEqual({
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
      mailTransport: 'smtp',
      smtp: { host: 'smtp.example.com', port: 587, secure: false, requireTls: false },
      mailFrom: 'sbuild@example.com',
      publicBaseUrl: 'https://sbuild.example.com',
      linkTtlHours: 24,
      unlockLinkTtlMin: 60,
      unlockWindowMin: 15,
      lockTotpThreshold: 5,
      lockPasswordThreshold: 20,
      editSessionTtlSec: 86400,
      editSessionLoginMaxAgeSec: 300,
      editSessionRateLimitPerMin: 10,
      deployCredentialRateLimitPerMin: 60,
      rekeyLeaseSec: 1800,
      auditRetentionDays: undefined,
    });
  });

  test('AUDIT_RETENTION_DAYS is off unless set, and refuses anything but 1 to 36500 days', () => {
    expect(loadConfig(ENV)).toHaveProperty('auditRetentionDays', undefined);
    expect(loadConfig({ ...ENV, AUDIT_RETENTION_DAYS: '365' }).auditRetentionDays).toBe(365);
    for (const AUDIT_RETENTION_DAYS of ['0', '-1', 'abc', '', '1.5', '36501']) {
      expect(() => loadConfig({ ...ENV, AUDIT_RETENTION_DAYS })).toThrow(/AUDIT_RETENTION_DAYS/);
    }
  });

  test('REKEY_LEASE_SEC defaults to 1800 and is capped at a day', () => {
    expect(loadConfig(ENV).rekeyLeaseSec).toBe(1800);
    expect(loadConfig({ ...ENV, REKEY_LEASE_SEC: '86400' }).rekeyLeaseSec).toBe(86400);
    for (const REKEY_LEASE_SEC of ['0', '-1', 'abc', '', '86401']) {
      expect(() => loadConfig({ ...ENV, REKEY_LEASE_SEC })).toThrow(/REKEY_LEASE_SEC/);
    }
  });

  test('DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN refuses anything but a positive integer', () => {
    for (const v of ['0', '-1', 'abc', '']) {
      expect(() => loadConfig({ ...ENV, DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN: v })).toThrow(/DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN/);
    }
  });

  test('edit session login age and rate limit default to 300 and 10', () => {
    const config = loadConfig(ENV);
    expect(config.editSessionLoginMaxAgeSec).toBe(300);
    expect(config.editSessionRateLimitPerMin).toBe(10);
    const overridden = loadConfig({ ...ENV, EDIT_SESSION_LOGIN_MAX_AGE_SEC: '60', EDIT_SESSION_RATE_LIMIT_PER_MIN: '30' });
    expect(overridden.editSessionLoginMaxAgeSec).toBe(60);
    expect(overridden.editSessionRateLimitPerMin).toBe(30);
    for (const v of ['0', '-1', 'abc', '']) {
      expect(() => loadConfig({ ...ENV, EDIT_SESSION_LOGIN_MAX_AGE_SEC: v })).toThrow(/EDIT_SESSION_LOGIN_MAX_AGE_SEC/);
      expect(() => loadConfig({ ...ENV, EDIT_SESSION_RATE_LIMIT_PER_MIN: v })).toThrow(/EDIT_SESSION_RATE_LIMIT_PER_MIN/);
    }
  });

  test('EDIT_SESSION_TTL_SEC defaults to 86400', () => {
    expect(loadConfig(ENV).editSessionTtlSec).toBe(86400);
    expect(loadConfig({ ...ENV, EDIT_SESSION_TTL_SEC: '3600' }).editSessionTtlSec).toBe(3600);
    for (const EDIT_SESSION_TTL_SEC of ['0', '-1', 'abc', '']) {
      expect(() => loadConfig({ ...ENV, EDIT_SESSION_TTL_SEC })).toThrow(/EDIT_SESSION_TTL_SEC/);
    }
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
      MAIL_TRANSPORT: 'smtp',
      SMTP_HOST: 'smtp.sendgrid.net',
      SMTP_PORT: '465',
      SMTP_SECURE: 'true',
      SMTP_REQUIRE_TLS: 'true',
      SMTP_USER: 'apikey',
      SMTP_PASSWORD: 'smtp-password',
      MAIL_FROM: 'SchrodingerBuild <sbuild@example.com>',
      PUBLIC_BASE_URL: 'https://sbuild.example.com/base/',
      LINK_TTL_HOURS: '48',
      UNLOCK_LINK_TTL_MIN: '30',
      UNLOCK_WINDOW_MIN: '10',
      LOCK_TOTP_THRESHOLD: '3',
      LOCK_PASSWORD_THRESHOLD: '50',
      EDIT_SESSION_TTL_SEC: '7200',
      EDIT_SESSION_LOGIN_MAX_AGE_SEC: '120',
      EDIT_SESSION_RATE_LIMIT_PER_MIN: '20',
      DEPLOY_CREDENTIAL_RATE_LIMIT_PER_MIN: '40',
      REKEY_LEASE_SEC: '600',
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
      mailTransport: 'smtp',
      smtp: { host: 'smtp.sendgrid.net', port: 465, secure: true, requireTls: true, user: 'apikey', password: 'smtp-password' },
      mailFrom: 'SchrodingerBuild <sbuild@example.com>',
      publicBaseUrl: 'https://sbuild.example.com/base',
      linkTtlHours: 48,
      unlockLinkTtlMin: 30,
      unlockWindowMin: 10,
      lockTotpThreshold: 3,
      lockPasswordThreshold: 50,
      editSessionTtlSec: 7200,
      editSessionLoginMaxAgeSec: 120,
      editSessionRateLimitPerMin: 20,
      deployCredentialRateLimitPerMin: 40,
      rekeyLeaseSec: 600,
    });
  });

  test('rejects a non-positive TOKEN_RATE_LIMIT_PER_MIN naming the variable', () => {
    for (const TOKEN_RATE_LIMIT_PER_MIN of ['0', '-1', 'abc', '']) {
      expect(() => loadConfig({ ...ENV, TOKEN_RATE_LIMIT_PER_MIN })).toThrow(/TOKEN_RATE_LIMIT_PER_MIN/);
    }
  });

  test('rejects missing DATABASE_URL naming the variable', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  test('rejects non-numeric PORT naming the variable', () => {
    expect(() => loadConfig({ ...ENV, PORT: 'abc' })).toThrow(/PORT/);
  });

  test('rejects non-boolean REQUIRE_HTTPS naming the variable', () => {
    expect(() => loadConfig({ ...ENV, REQUIRE_HTTPS: 'yes' })).toThrow(/REQUIRE_HTTPS/);
  });

  test('TRUST_PROXY accepts booleans, a hop count, or a list of IPs/CIDRs', () => {
    const trustProxy = (TRUST_PROXY?: string) => loadConfig({ ...ENV, TRUST_PROXY }).trustProxy;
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
      expect(() => loadConfig({ ...ENV, TRUST_PROXY })).toThrow(/TRUST_PROXY/);
    }
  });

  test('smtp transport requires SMTP_HOST and MAIL_FROM', () => {
    const { SMTP_HOST: _host, MAIL_FROM: _from, ...noMail } = SMTP_ENV;
    expect(() => loadConfig(noMail)).toThrow(/^Invalid configuration: .*SMTP_HOST/);
    expect(() => loadConfig(noMail)).toThrow(/MAIL_FROM/);
    expect(() => loadConfig({ ...noMail, MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'a@b.c' })).toThrow(
      /^Invalid configuration: SMTP_HOST/,
    );
    expect(() => loadConfig({ ...noMail, MAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example.com' })).toThrow(
      /^Invalid configuration: MAIL_FROM/,
    );
    expect(() => loadConfig({ ...SMTP_ENV, SMTP_HOST: '' })).toThrow(/SMTP_HOST/);
  });

  test('SMTP_HOST must not be blank and is trimmed', () => {
    for (const SMTP_HOST of ['', ' ', '  \t ']) {
      expect(() => loadConfig({ ...SMTP_ENV, SMTP_HOST }), JSON.stringify(SMTP_HOST)).toThrow(
        /^Invalid configuration: SMTP_HOST/,
      );
    }
    expect(loadConfig({ ...SMTP_ENV, SMTP_HOST: ' smtp.example.com ' }).smtp?.host).toBe('smtp.example.com');
  });

  test('reports missing mail settings together with other configuration problems', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', PORT: 'abc' })).toThrow(
      /^Invalid configuration: PORT: .*; PUBLIC_BASE_URL: .*; SMTP_HOST: .*; MAIL_FROM: /,
    );
  });

  test('SMTP_USER and SMTP_PASSWORD must be set together', () => {
    expect(() => loadConfig({ ...SMTP_ENV, SMTP_USER: 'apikey' })).toThrow(/^Invalid configuration: SMTP_PASSWORD/);
    expect(() => loadConfig({ ...SMTP_ENV, SMTP_PASSWORD: 'pw' })).toThrow(/^Invalid configuration: SMTP_USER/);
  });

  test('rejects invalid MAIL_TRANSPORT, SMTP_PORT, SMTP_SECURE and SMTP_REQUIRE_TLS naming the variable', () => {
    expect(() => loadConfig({ ...SMTP_ENV, MAIL_TRANSPORT: 'sendmail' })).toThrow(/MAIL_TRANSPORT/);
    expect(() => loadConfig({ ...SMTP_ENV, SMTP_PORT: '70000' })).toThrow(/SMTP_PORT/);
    expect(() => loadConfig({ ...SMTP_ENV, SMTP_SECURE: 'yes' })).toThrow(/SMTP_SECURE/);
    for (const SMTP_REQUIRE_TLS of ['yes', '']) {
      expect(() => loadConfig({ ...SMTP_ENV, SMTP_REQUIRE_TLS })).toThrow(/SMTP_REQUIRE_TLS/);
    }
  });

  test('PUBLIC_BASE_URL must be https except localhost', () => {
    const publicBaseUrl = (PUBLIC_BASE_URL?: string) => loadConfig({ ...ENV, PUBLIC_BASE_URL }).publicBaseUrl;
    expect(publicBaseUrl('http://localhost:8080')).toBe('http://localhost:8080');
    expect(publicBaseUrl('http://127.0.0.1')).toBe('http://127.0.0.1');
    expect(publicBaseUrl('https://a.example/')).toBe('https://a.example');
    expect(publicBaseUrl('https://a.example/sbuild/')).toBe('https://a.example/sbuild');
    for (const bad of [
      undefined,
      '',
      'http://example.com',
      'http://localhost.example.com',
      'ftp://a.example',
      'not a url',
      'https://a.example/?x=1',
      'https://a.example/#x',
      'https://user:pw@a.example',
    ]) {
      expect(() => publicBaseUrl(bad), String(bad)).toThrow(/^Invalid configuration: PUBLIC_BASE_URL/);
    }
  });

  test('lockout and link defaults', () => {
    expect(loadConfig(ENV)).toMatchObject({
      linkTtlHours: 24,
      unlockLinkTtlMin: 60,
      unlockWindowMin: 15,
      lockTotpThreshold: 5,
      lockPasswordThreshold: 20,
    });
    expect(() => loadConfig({ ...ENV, LOCK_TOTP_THRESHOLD: '0' })).toThrow(/LOCK_TOTP_THRESHOLD/);
  });

  test('log transport does not need SMTP settings', () => {
    const config = loadConfig(ENV);
    expect(config.mailTransport).toBe('log');
    expect(config.smtp).toBeUndefined();
    expect(config.publicBaseUrl).toBe('http://localhost:8080');
  });
});
