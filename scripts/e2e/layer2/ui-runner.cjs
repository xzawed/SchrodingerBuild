// Runs inside the UI extension host. Records the import rejection.
// The result file holds message ids, never document text.
const assert = require('node:assert/strict');
const fs = require('node:fs');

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
  const result = {
    r5: step === undefined ? { status: 'fail' } : { status: step.messages.includes('importRepoNotEmpty') && step.ok === false ? 'pass' : 'fail', ok: step.ok, messages: step.messages },
  };
  fs.writeFileSync(process.env.SBUILD_LAYER2_RESULT, JSON.stringify(result));
  assert.equal(result.r5.status, 'pass');
};
