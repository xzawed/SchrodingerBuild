// Runs inside the workspace extension host, on a local folder at /workspace (no container).
// Observes the document tracker and seals one untitled editor. Writes booleans and counts only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function docState() {
  return vscode.commands.executeCommand('sbuild.ws.layer2', 'doc');
}

async function until(pred, ms) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await sleep(200);
  }
  return last;
}

exports.run = async function run() {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const file = path.join(root, 'note.txt');
  fs.writeFileSync(file, 'one\n');
  const opened = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  await vscode.window.showTextDocument(opened);
  const clean = await until(async () => {
    const state = await docState();
    return state && state.open && state.hasBase && !state.dirty && state.baseMatchesText && state.baseMatchesDisk ? state : undefined;
  }, 10_000);

  const editor = vscode.window.activeTextEditor;
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'X'));
  await sleep(200);
  const dirty = await docState();

  await vscode.commands.executeCommand('workbench.action.files.revert');
  await until(async () => {
    const state = await docState();
    return state && !state.dirty ? state : undefined;
  }, 5_000);

  fs.writeFileSync(file, 'two\n');
  let reload = 'none';
  const reloaded = await until(async () => {
    const state = await docState();
    const text = vscode.window.activeTextEditor?.document.getText();
    if (state && !state.dirty && state.baseMatchesText && state.baseMatchesDisk && text === 'two\n') return state;
    return undefined;
  }, 5_000);
  if (reloaded) reload = 'auto';
  let disk = reloaded;
  if (!disk) {
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await sleep(500);
    disk = await docState();
    const text = vscode.window.activeTextEditor?.document.getText();
    if (disk && !disk.dirty && disk.baseMatchesText && disk.baseMatchesDisk && text === 'two\n') reload = 'revert';
  }

  const untitled = await vscode.workspace.openTextDocument({ content: 'draft\n' });
  await vscode.window.showTextDocument(untitled);
  await sleep(200);
  const draft = await vscode.commands.executeCommand('sbuild.ws.layer2', 'draft');
  const destroyed = await vscode.commands.executeCommand('sbuild.ws.layer2', 'destroy');

  const result = {
    folder: root === '/workspace' ? '/workspace' : 'other',
    r7: {
      clean: Boolean(clean && clean.baseMatchesText && clean.baseMatchesDisk && !clean.dirty),
      dirty: Boolean(dirty && dirty.dirty && dirty.hasBase && !dirty.baseMatchesText && dirty.baseMatchesDisk),
    },
    r8: {
      reload,
      baseMatchesText: Boolean(disk && disk.baseMatchesText),
      baseMatchesDisk: Boolean(disk && disk.baseMatchesDisk),
      dirty: Boolean(disk && disk.dirty),
    },
    r6: {
      untitled: draft?.untitled ?? 0,
      saved: draft?.saved ?? 0,
      failed: draft?.failed ?? null,
      discarded: destroyed?.discarded ?? null,
      copies: destroyed?.copies ?? null,
      inPlace: destroyed?.inPlace ?? null,
      kept: destroyed?.kept ?? null,
      filesLeft: destroyed?.filesLeft ?? null,
    },
  };
  fs.writeFileSync(process.env.SBUILD_LAYER2_RESULT, JSON.stringify(result));
  try {
    fs.unlinkSync(file);
  } catch {
    // The note is only a fixture. Leaving it is not a measurement failure.
  }
  assert.equal(result.r7.clean, true);
  assert.equal(result.r7.dirty, true);
  assert.equal(result.r8.reload === 'none', false);
  assert.equal(result.r6.untitled, 1);
  assert.equal(result.r6.saved, 1);
  assert.equal(result.r6.discarded, 1);
  assert.equal(result.r6.copies, 0);
  assert.equal(result.r6.filesLeft, 0);
};
