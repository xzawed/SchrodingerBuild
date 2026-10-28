// Spike prototype (workspace/container side). Throwaway code: not reused in M2-B.
const vscode = require('vscode');
const os = require('node:os');
const crypto = require('node:crypto');

let secret;

function whereAmI() {
  return {
    side: 'ws',
    platform: process.platform,
    hostname: os.hostname(),
    remoteName: vscode.env.remoteName ?? null,
    pid: process.pid,
    execPath: process.execPath,
    folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString()),
  };
}

function receiveSecret(arg) {
  const argType = typeof arg === 'string' ? 'string' : Object.prototype.toString.call(arg);
  const buf = typeof arg === 'string' ? Buffer.from(arg, 'base64') : Buffer.from(arg?.buffer ?? arg ?? []);
  secret?.fill(0);
  secret = buf;
  return {
    hostname: os.hostname(),
    platform: process.platform,
    argType,
    len: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

function activate(context) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 999);
  item.text = `SB-WS ${process.platform}/${os.hostname()}`;
  item.show();
  context.subscriptions.push(
    item,
    vscode.commands.registerCommand('sbuildSpikeWs.whereAmI', whereAmI),
    vscode.commands.registerCommand('sbuildSpikeWs.receiveSecret', receiveSecret),
  );
}

function deactivate() {
  secret?.fill(0);
}

module.exports = { activate, deactivate };
