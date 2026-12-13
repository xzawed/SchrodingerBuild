// M5 language design 6: Maven reads no HTTP(S)_PROXY variable, only <proxies> in the user settings file, so with
// `sbuild.containerProxy` set the extension writes one into the container (/root, tmpfs). No vscode: the tests load it.

/** Writes stdin to the Maven user settings file. Fixed text: the proxy goes in through stdin, never the command. */
export const MAVEN_SETTINGS_SCRIPT = 'mkdir -p /root/.m2 && cat > /root/.m2/settings.xml';

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

function xmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * The whole settings file for the proxy `containerProxySetting` accepted (its `url`, an origin). Two entries with the
 * same host and port: Maven picks the one whose <protocol> matches the repository's scheme. Maven 3.9 talks plain
 * HTTP to the proxy either way, so an https:// proxy does not serve Maven downloads (docs/extension.md).
 */
export function mavenProxySettings(proxyUrl: string): string {
  const url = new URL(proxyUrl);
  // URL keeps an IPv6 host in brackets; Maven's <host> takes the bare address.
  const host = xmlText(url.hostname.replace(/^\[(.*)\]$/, '$1'));
  // URL drops the scheme's default port, which Maven would otherwise not know.
  const port = url.port !== '' ? url.port : DEFAULT_PORTS[url.protocol];
  if (port === undefined) throw new TypeError('unsupported proxy scheme');
  const entry = (id: string, protocol: string) =>
    [
      '    <proxy>',
      `      <id>${id}</id>`,
      '      <active>true</active>',
      `      <protocol>${protocol}</protocol>`,
      `      <host>${host}</host>`,
      `      <port>${port}</port>`,
      '      <nonProxyHosts>localhost|127.0.0.1</nonProxyHosts>',
      '    </proxy>',
    ].join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '    xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.2.0 https://maven.apache.org/xsd/settings-1.2.0.xsd">',
    '  <proxies>',
    entry('sbuild-http', 'http'),
    entry('sbuild-https', 'https'),
    '  </proxies>',
    '</settings>',
    '',
  ].join('\n');
}
