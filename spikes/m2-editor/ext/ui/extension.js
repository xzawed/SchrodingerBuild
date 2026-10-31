// Spike prototype (UI side). Throwaway code: not reused in M2-B.
const vscode = require('vscode');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WORK = process.env.SBUILD_SPIKE_WORK || 'D:\\sbuild-spike-work';
const LOG = path.join(WORK, 'ext-log.jsonl');
const SCRIPT = path.join(WORK, 'ui-script.json');
const session = crypto.randomBytes(4).toString('hex');
const firstError = {};
let out;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(event, data = {}) {
  const line = JSON.stringify({
    t: Date.now(),
    iso: new Date().toISOString(),
    session,
    app: vscode.env.appName,
    remote: vscode.env.remoteName ?? null,
    event,
    ...data,
  });
  try {
    fs.appendFileSync(LOG, line + '\n');
  } catch {
    /* work dir missing: output channel only */
  }
  out?.appendLine(line);
}

function containerUri(args) {
  const json = args.json ?? { containerName: '/' + args.name };
  const authority = args.rawAuthority ?? 'attached-container+' + Buffer.from(JSON.stringify(json), 'utf8').toString('hex');
  return vscode.Uri.parse(`vscode-remote://${authority}${args.folder ?? '/workspace'}`);
}

async function waitCommand(id, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const cmds = await vscode.commands.getCommands(true);
    if (cmds.includes(id)) return true;
    await sleep(500);
  }
  return false;
}

function wsFile(rel) {
  const f = vscode.workspace.workspaceFolders?.[0];
  if (!f) throw new Error('no workspace folder');
  return vscode.Uri.joinPath(f.uri, rel);
}

// Leak-scan steps pass redact: true so canary file names never reach this extension's own logs.
const shown = (a) => (a.redact ? '[redacted]' : a.rel);

function summarizeLocation(l) {
  const uri = l.targetUri ?? l.uri;
  const range = l.targetRange ?? l.range;
  return { scheme: uri.scheme, path: uri.path, line: range.start.line };
}

const actions = {
  async whereAmI() {
    log('whereAmI', {
      side: 'ui',
      platform: process.platform,
      hostname: os.hostname(),
      authority: vscode.workspace.workspaceFolders?.[0]?.uri.authority ?? null,
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString()),
    });
  },
  async wsWhereAmI(a) {
    const ok = await waitCommand('sbuildSpikeWs.whereAmI', a.timeoutMs ?? 30000);
    if (!ok) return log('wsWhereAmI', { ok: false, reason: 'command not registered' });
    const r = await vscode.commands.executeCommand('sbuildSpikeWs.whereAmI');
    log('wsWhereAmI', { ok: true, result: r });
  },
  async sendSecret() {
    const ok = await waitCommand('sbuildSpikeWs.receiveSecret', 30000);
    if (!ok) return log('sendSecret', { ok: false, reason: 'command not registered' });
    const secret = crypto.randomBytes(32);
    const sha = crypto.createHash('sha256').update(secret).digest('hex');
    for (const mode of ['base64', 'uint8array']) {
      const arg = mode === 'base64' ? secret.toString('base64') : new Uint8Array(secret);
      const t0 = performance.now();
      try {
        const r = await vscode.commands.executeCommand('sbuildSpikeWs.receiveSecret', arg);
        log('sendSecret', { mode, ok: r?.sha256 === sha, rtMs: +(performance.now() - t0).toFixed(1), result: r });
      } catch (e) {
        log('sendSecret', { mode, ok: false, error: String(e) });
      }
    }
    secret.fill(0);
  },
  async installVsix(a) {
    const t0 = Date.now();
    try {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(a.path));
      log('installVsix', { ok: true, ms: Date.now() - t0 });
    } catch (e) {
      log('installVsix', { ok: false, error: String(e) });
    }
  },
  async openFile(a) {
    const doc = await vscode.workspace.openTextDocument(wsFile(a.rel));
    await vscode.window.showTextDocument(doc, { preview: false });
    log('openFile', { rel: shown(a), languageId: doc.languageId });
  },
  async waitDiag(a) {
    const t0 = Date.now();
    while (!firstError[a.ext] && Date.now() - t0 < (a.timeoutMs ?? 300000)) await sleep(100);
    log('waitDiag', { ext: a.ext, found: !!firstError[a.ext], waitedMs: Date.now() - t0 });
  },
  async lsp(a) {
    const uri = wsFile(a.rel);
    const pos = new vscode.Position(a.line, a.character);
    const t0 = Date.now();
    try {
      if (a.kind === 'completion') {
        const r = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', uri, pos);
        const labels = r.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
        log('lsp', { kind: a.kind, rel: a.rel, ms: Date.now() - t0, count: labels.length, sample: labels.slice(0, 15) });
      } else if (a.kind === 'definition') {
        const r = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, pos)) ?? [];
        log('lsp', { kind: a.kind, rel: a.rel, ms: Date.now() - t0, count: r.length, targets: r.map(summarizeLocation) });
      } else if (a.kind === 'hover') {
        const r = (await vscode.commands.executeCommand('vscode.executeHoverProvider', uri, pos)) ?? [];
        log('lsp', { kind: a.kind, rel: a.rel, ms: Date.now() - t0, count: r.length });
      } else if (a.kind === 'diagnostics') {
        const d = vscode.languages.getDiagnostics(uri);
        log('lsp', { kind: a.kind, rel: a.rel, count: d.length, items: d.map((x) => ({ sev: x.severity, line: x.range.start.line, source: x.source, msg: x.message.slice(0, 120) })) });
      }
    } catch (e) {
      log('lsp', { kind: a.kind, rel: a.rel, ok: false, error: String(e) });
    }
  },
  async appendText(a) {
    const editor = await vscode.window.showTextDocument(wsFile(a.rel), { preview: false });
    const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
    await editor.edit((e) => e.insert(end, a.text));
    log('appendText', { rel: shown(a), chars: a.text.length });
  },
  async save() {
    const ok = await vscode.workspace.saveAll(false);
    log('save', { ok });
  },
  async findInFiles(a) {
    await vscode.commands.executeCommand('workbench.action.findInFiles', { query: a.query, triggerSearch: true });
    log('findInFiles', { queryLength: a.query.length });
  },
  async quickOpen(a) {
    await vscode.commands.executeCommand('workbench.action.quickOpen', a.text);
    log('quickOpen', { textLength: a.text.length });
  },
  async command(a) {
    try {
      const r = await vscode.commands.executeCommand(a.id, ...(a.args ?? []));
      log('command', { id: a.id, ok: true, result: r ?? null });
    } catch (e) {
      log('command', { id: a.id, ok: false, error: String(e) });
    }
  },
  async poll(a) {
    const end = Date.now() + a.ms;
    log('poll', { ms: a.ms });
    while (Date.now() < end) {
      await sleep(1000);
      if (readQueue().length > 0) await runScript();
    }
    log('pollEnd', {});
  },
  async listCommands(a) {
    const re = new RegExp(a.pattern, 'i');
    const ids = (await vscode.commands.getCommands(true)).filter((id) => re.test(id)).sort();
    log('listCommands', { pattern: a.pattern, count: ids.length, ids });
  },
  async getConfig(a) {
    const values = {};
    for (const key of a.keys) {
      const i = vscode.workspace.getConfiguration().inspect(key);
      values[key] = { effective: vscode.workspace.getConfiguration().get(key), workspace: i?.workspaceValue ?? null, user: i?.globalValue ?? null };
    }
    log('getConfig', { values });
  },
  async sleep(a) {
    await sleep(a.ms);
  },
  async mark(a) {
    log('mark', { label: a.label });
  },
  async openContainer(a) {
    const uri = containerUri(a);
    log('openContainer', { uri: uri.toString(), newWindow: !!a.newWindow });
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: !!a.newWindow });
  },
  async openLocal(a) {
    log('openLocal', { path: a.path, newWindow: !!a.newWindow });
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(a.path), { forceNewWindow: !!a.newWindow });
  },
};

const WINDOW_CHANGING = new Set(['openContainer', 'openLocal']);

function readQueue() {
  try {
    return JSON.parse(fs.readFileSync(SCRIPT, 'utf8'));
  } catch {
    return [];
  }
}

async function runScript() {
  const kind = vscode.env.remoteName ? 'container' : 'local';
  for (;;) {
    const queue = readQueue();
    const step = queue[0];
    if (!step) return;
    if (step.when && step.when !== kind) {
      log('scriptWait', { want: step.when, kind });
      return;
    }
    fs.writeFileSync(SCRIPT, JSON.stringify(queue.slice(1), null, 1));
    log('step', { action: step.action });
    try {
      await actions[step.action](step);
    } catch (e) {
      log('stepError', { action: step.action, error: step.redact ? '[redacted]' : String(e) });
    }
    if (WINDOW_CHANGING.has(step.action) && !step.newWindow) return;
  }
}

function activate(context) {
  out = vscode.window.createOutputChannel('SB Spike UI');
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  item.text = `SB-UI ${process.platform}/${os.hostname()}`;
  item.show();
  context.subscriptions.push(
    out,
    item,
    vscode.languages.onDidChangeDiagnostics((e) => {
      for (const uri of e.uris) {
        const ext = path.posix.extname(uri.path);
        if (firstError[ext]) continue;
        const errs = vscode.languages.getDiagnostics(uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
        if (errs.length === 0) continue;
        firstError[ext] = Date.now();
        log('firstErrorDiagnostic', { ext, scheme: uri.scheme, count: errs.length, source: errs[0].source ?? null });
      }
    }),
    vscode.commands.registerCommand('sbuildSpikeUi.whereAmI', actions.whereAmI),
    vscode.commands.registerCommand('sbuildSpikeUi.sendSecret', actions.sendSecret),
    vscode.commands.registerCommand('sbuildSpikeUi.runScript', runScript),
    vscode.commands.registerCommand('sbuildSpikeUi.openContainer', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'container name' });
      if (name) await actions.openContainer({ name });
    }),
    vscode.commands.registerCommand('sbuildSpikeUi.openLocal', async () => {
      const p = await vscode.window.showInputBox({ prompt: 'local folder' });
      if (p) await actions.openLocal({ path: p });
    }),
  );
  log('activated', {
    side: 'ui',
    platform: process.platform,
    hostname: os.hostname(),
    authority: vscode.workspace.workspaceFolders?.[0]?.uri.authority ?? null,
    folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString()),
  });
  runScript().catch((e) => log('scriptError', { error: String(e) }));
}

function deactivate() {}

module.exports = { activate, deactivate };
