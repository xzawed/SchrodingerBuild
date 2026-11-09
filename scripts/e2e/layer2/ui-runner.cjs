// Runs inside the UI extension host. Records the import rejection and the untitled collector.
// The result file holds message ids and counts, never document text.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vscode = require('vscode');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function commandStep() {
  const logPath = process.env.SBUILD_DEV_LOG;
  if (!logPath || !fs.existsSync(logPath)) return undefined;
  const rows = fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  return rows.find((row) => row.type === 'step' && row.step === 'command' && Array.isArray(row.messages));
}

exports.run = async function run() {
  const deadline = Date.now() + 90_000;
  let step;
  while (Date.now() < deadline) {
    step = commandStep();
    if (step !== undefined) break;
    await sleep(250);
  }
  const doc = await vscode.workspace.openTextDocument({ content: 'layer2\n' });
  await vscode.window.showTextDocument(doc);
  await sleep(300);
  const collected = await vscode.commands.executeCommand('sbuild.layer2.untitled');
  const result = {
    r5: step === undefined ? { status: 'fail' } : { status: step.messages.includes('importRepoNotEmpty') && step.ok === false ? 'pass' : 'fail', ok: step.ok, messages: step.messages },
    untitledCollector: collected ?? { count: 0, namesOk: false },
  };
  fs.writeFileSync(process.env.SBUILD_LAYER2_RESULT, JSON.stringify(result));
  assert.equal(result.r5.status, 'pass');
  assert.equal(result.untitledCollector.count, 1);
  assert.equal(result.untitledCollector.namesOk, true);
};
