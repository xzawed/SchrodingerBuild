import { StringDecoder } from 'node:string_decoder';

// Far more than the longest password a login accepts (1024 characters of at most 4 bytes).
const MAX_STDIN_BYTES = 8192;

const STRAY_KEY = 'a key that types no character was pressed (an arrow key, Tab, ...); nothing was changed, start again';

/** The message is safe to print: it never quotes what was read. */
export class PasswordInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordInputError';
  }
}

interface Output {
  write(text: string): unknown;
}

/**
 * Takes a new password from a pipe or from a prompt that does not show it. There is no way to give it as an
 * argument: a command line stays in the shell's history and in the process list.
 */
export async function readPassword(fromStdin: boolean, input: NodeJS.ReadStream, output: Output): Promise<string> {
  if (fromStdin) {
    if (input.isTTY) throw new PasswordInputError('--password-stdin reads a pipe; leave it out to type the password');
    return fromPipe(input);
  }
  if (!input.isTTY) {
    throw new PasswordInputError('there is no terminal to ask at; pipe the password and add --password-stdin');
  }
  const [first, again] = await typedLines(['New password: ', 'The same again: '], input, output);
  if (first !== again) throw new PasswordInputError('the two passwords differ');
  return first!;
}

async function fromPipe(input: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Buffer | string);
    size += bytes.length;
    if (size > MAX_STDIN_BYTES) throw new PasswordInputError('standard input is too long for a password');
    chunks.push(bytes);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new PasswordInputError('standard input is not UTF-8 text');
  }
  // `printf '%s\n'` and `echo` end the line; that end is not a part of the password.
  const line = text.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(line)) throw new PasswordInputError('standard input has more than one line');
  return line;
}

// Raw mode for all the questions together, so keys typed between two of them are not shown either.
function typedLines(prompts: string[], input: NodeJS.ReadStream, output: Output): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw;
    // A character of several bytes can arrive split across two chunks.
    const decoder = new StringDecoder('utf8');
    const lines: string[] = [];
    let line = '';
    let last = '';
    let strayKey = false;
    const finish = (err?: Error): void => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      if (err) reject(err);
      else resolve(lines);
    };
    const onEnd = (): void => finish(new PasswordInputError('cancelled'));
    const onData = (chunk: Buffer | string): void => {
      for (const ch of typeof chunk === 'string' ? chunk : decoder.write(chunk)) {
        const endsCrLf = ch === '\n' && last === '\r';
        last = ch;
        if (endsCrLf) continue;
        if (ch === '\r' || ch === '\n') {
          // Not before the line ends: the rest of it would be typed into the shell, and shown there.
          if (strayKey) return finish(new PasswordInputError(STRAY_KEY));
          lines.push(line);
          line = '';
          if (lines.length === prompts.length) return finish();
          output.write(`\n${prompts[lines.length]}`);
        } else if (ch === '\u0003' || (ch === '\u0004' && line === '')) {
          return onEnd();
        } else if (ch === '\u007f' || ch === '\b') {
          line = Array.from(line).slice(0, -1).join('');
        } else if (ch >= ' ') {
          line += ch;
        } else {
          // An arrow key sends ESC and then characters, which would end up in the password unseen.
          strayKey = true;
        }
      }
    };
    input.setRawMode(true);
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
    output.write(prompts[0]!);
  });
}
