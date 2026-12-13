import { expect, test } from 'vitest';
import { containerProxySetting } from '../src/container.js';
import { MAVEN_SETTINGS_SCRIPT, mavenProxySettings } from '../src/maven-settings.js';

// M5-B3 Task 2: Maven reads no HTTP(S)_PROXY variable, only <proxies> in ~/.m2/settings.xml (M5 language design 6).
const proxies = (xml: string) =>
  [...xml.matchAll(/<proxy>([\s\S]*?)<\/proxy>/g)].map(([, body]) => {
    const field = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(body!)?.[1];
    return {
      id: field('id'),
      active: field('active'),
      protocol: field('protocol'),
      host: field('host'),
      port: field('port'),
      nonProxyHosts: field('nonProxyHosts'),
    };
  });

test('writes an http and an https proxy for the same host and port', () => {
  const xml = mavenProxySettings('http://proxy.example:3128');
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
  expect(xml).toContain('<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0"');
  const common = { active: 'true', host: 'proxy.example', port: '3128', nonProxyHosts: 'localhost|127.0.0.1' };
  expect(proxies(xml)).toEqual([
    { id: 'sbuild-http', protocol: 'http', ...common },
    { id: 'sbuild-https', protocol: 'https', ...common },
  ]);
});

test("fills in the scheme's default port", () => {
  expect(proxies(mavenProxySettings('http://proxy.example')).map((p) => p.port)).toEqual(['80', '80']);
  expect(proxies(mavenProxySettings('https://proxy.example')).map((p) => p.port)).toEqual(['443', '443']);
  // The setting's origin drops a default port it was given (Review Focus 1).
  const origin = containerProxySetting('http://proxy.example:80');
  expect(origin).toEqual({ kind: 'ok', url: 'http://proxy.example' });
  if (origin.kind !== 'ok') throw new Error('unreachable');
  expect(proxies(mavenProxySettings(origin.url)).map((p) => p.port)).toEqual(['80', '80']);
});

test('strips the brackets of an IPv6 host', () => {
  expect(proxies(mavenProxySettings('http://[::1]:3128')).map((p) => p.host)).toEqual(['::1', '::1']);
});

test('has no user, password or path', () => {
  const xml = mavenProxySettings('https://proxy.example:8443');
  expect(xml).not.toContain('<username>');
  expect(xml).not.toContain('<password>');
  expect(xml).not.toContain('8443/');
});

test('the script only creates the folder and writes stdin', () => {
  expect(MAVEN_SETTINGS_SCRIPT).toBe('mkdir -p /root/.m2 && cat > /root/.m2/settings.xml');
});
