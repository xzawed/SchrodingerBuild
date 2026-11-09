// Waits until the dev harness writes a step, then returns. The parent process enforces the time limit.
const fs = require('node:fs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

exports.run = async function run() {
  const logPath = process.env.SBUILD_DEV_LOG;
  const deadline = Date.now() + 7 * 60_000;
  while (Date.now() < deadline) {
    if (logPath && fs.existsSync(logPath)) {
      for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
        if (line === '') continue;
        try {
          const row = JSON.parse(line);
          // 'switching' is written before the window changes. Wait for the finished step or the queue end.
          if (row.type === 'queueDone') return;
          if (row.type === 'step' && row.phase !== 'switching' && row.phase !== 'resumed') return;
        } catch {
          // A torn last line is ignored.
        }
      }
    }
    await sleep(500);
  }
};
