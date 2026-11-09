import { runDecryptor } from './run.js';

async function readToken(): Promise<string> {
  if (process.env.SBUILD_BUILD_TOKEN !== undefined) {
    console.error('decryptor: refuse a build token in the environment');
    process.exit(1);
  }
  if (process.stdin.isTTY) {
    console.error('decryptor: pass the build token on stdin');
    process.exit(1);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const buf = Buffer.concat(chunks);
  try {
    const text = buf.toString('utf8').replace(/\r?\n$/, '');
    if (text.length < 1 || text.length > 256 || text.includes('\n') || text.includes('\r')) {
      console.error('decryptor: build token must be one line of at most 256 characters');
      process.exit(1);
    }
    return text;
  } finally {
    buf.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

const server = process.env.SBUILD_SERVER;
const cipherRoot = process.argv[2] ?? process.env.SBUILD_CIPHER_ROOT ?? '/cipher';
const plainRoot = process.argv[3] ?? process.env.SBUILD_PLAIN_ROOT ?? '/plain';
if (server === undefined || server === '') {
  console.error('decryptor: SBUILD_SERVER is required');
  process.exit(1);
}

const token = await readToken();
const result = await runDecryptor({ server, cipherRoot, plainRoot, token });
console.log(result.summary);
process.exit(result.ok ? 0 : 1);
