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

test('writes only the host and port, no user, password or path', () => {
  // The whole file: nothing of the setting but its host and port reaches the container.
  const entry = (id: string, protocol: string) =>
    `    <proxy>\n      <id>${id}</id>\n      <active>true</active>\n      <protocol>${protocol}</protocol>\n` +
    `      <host>proxy.example</host>\n      <port>8443</port>\n      <nonProxyHosts>localhost|127.0.0.1</nonProxyHosts>\n    </proxy>\n`;
  expect(mavenProxySettings('https://proxy.example:8443')).toBe(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"\n' +
      '    xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.2.0 https://maven.apache.org/xsd/settings-1.2.0.xsd">\n' +
      '  <proxies>\n' +
      entry('sbuild-http', 'http') +
      entry('sbuild-https', 'https') +
      '  </proxies>\n</settings>\n',
  );
});

test('escapes the XML characters a host may carry', () => {
  // URL accepts & ' " in a host name and containerProxySetting passes them on (Grok review).
  const setting = containerProxySetting(`http://a&b'c"d:3128`);
  expect(setting).toEqual({ kind: 'ok', url: `http://a&b'c"d:3128` });
  if (setting.kind !== 'ok') throw new Error('unreachable');
  expect(proxies(mavenProxySettings(setting.url)).map((p) => p.host)).toEqual(['a&amp;b&apos;c&quot;d', 'a&amp;b&apos;c&quot;d']);
});

test('the script only creates the folder and writes stdin', () => {
  expect(MAVEN_SETTINGS_SCRIPT).toBe('mkdir -p /root/.m2 && cat > /root/.m2/settings.xml');
});
