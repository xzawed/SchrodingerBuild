import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { readPassword } from '../src/password-input.js';

type Input = Parameters<typeof readPassword>[1];

function pipe(...chunks: Array<string | Buffer>): Input {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return stream as unknown as Input;
}

// A terminal: it notes raw mode, which is what keeps typed characters off the screen.
function terminal() {
  const raw: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      raw.push(mode);
      input.isRaw = mode;
      return input;
    },
  });
  let shown = '';
  const output = { write: (text: string) => ((shown += text), true) };
  return { input: input as unknown as Input, type: (keys: string | Buffer) => input.write(keys), hangUp: () => input.end(), output, raw, shown: () => shown };
}

const noOutput = { write: () => expect.unreachable() };

describe('readPassword from standard input', () => {
  test.each([
    { name: 'a line', chunks: ['correct horse\n'], password: 'correct horse' },
    { name: 'a Windows line', chunks: ['correct horse\r\n'], password: 'correct horse' },
    { name: 'text without a line end', chunks: ['correct horse'], password: 'correct horse' },
    { name: 'leading "-" and white space around it', chunks: ['- correct horse \n'], password: '- correct horse ' },
    { name: 'a character split over two chunks', chunks: [Buffer.from('비밀번호').subarray(0, 4), Buffer.from('비밀번호\n').subarray(4)], password: '비밀번호' },
    { name: 'text after a byte order mark', chunks: ['\ufeffcorrect horse\n'], password: 'correct horse' },
  ])('takes $name', async ({ chunks, password }) => {
    expect(await readPassword(true, pipe(...chunks), noOutput)).toBe(password);
  });

  test.each([
    { name: 'more than one line', chunks: ['correct horse\nbattery\n'], reason: 'standard input has more than one line' },
    { name: 'bytes that are not UTF-8', chunks: [Buffer.from([0x61, 0xff, 0x62])], reason: 'standard input is not UTF-8 text' },
    { name: 'far too much', chunks: ['x'.repeat(9000)], reason: 'standard input is too long for a password' },
  ])('refuses $name without quoting it', async ({ chunks, reason }) => {
    await expect(readPassword(true, pipe(...chunks), noOutput)).rejects.toMatchObject({ name: 'PasswordInputError', message: reason });
  });

  test('refuses a terminal, which would show what is typed', async () => {
    const t = terminal();
    await expect(readPassword(true, t.input, t.output)).rejects.toMatchObject({
      message: '--password-stdin reads a pipe; leave it out to type the password',
    });
    expect(t.raw).toEqual([]);
  });
});

describe('readPassword at a terminal', () => {
  test('asks twice, shows nothing that is typed and leaves raw mode', async () => {
    const t = terminal();
    const read = readPassword(false, t.input, t.output);
    t.type('correct ');
    t.type('horsf\u007fe\r');
    t.type('correct horse\r');
    expect(await read).toBe('correct horse');
    expect(t.shown()).toBe('New password: \nThe same again: \n');
    expect(t.raw).toEqual([true, false]);
  });

  test('takes both lines from one paste, and a character split over two chunks', async () => {
    const t = terminal();
    const read = readPassword(false, t.input, t.output);
    const bytes = Buffer.from('비밀번호\r\n비밀번호\r\n');
    t.type(bytes.subarray(0, 4));
    t.type(bytes.subarray(4));
    expect(await read).toBe('비밀번호');
  });

  test('refuses two different passwords', async () => {
    const t = terminal();
    const read = readPassword(false, t.input, t.output);
    t.type('correct horse\rcorrect house\r');
    await expect(read).rejects.toMatchObject({ name: 'PasswordInputError', message: 'the two passwords differ' });
    expect(t.shown()).not.toContain('correct');
    expect(t.raw).toEqual([true, false]);
  });

  test.each([
    { name: 'Ctrl+C', act: (t: ReturnType<typeof terminal>) => t.type('corr\u0003') },
    { name: 'Ctrl+D on an empty line', act: (t: ReturnType<typeof terminal>) => t.type('\u0004') },
    { name: 'the end of the terminal', act: (t: ReturnType<typeof terminal>) => t.hangUp() },
  ])('$name cancels and leaves raw mode', async ({ act }) => {
    const t = terminal();
    const read = readPassword(false, t.input, t.output);
    act(t);
    await expect(read).rejects.toMatchObject({ name: 'PasswordInputError', message: 'cancelled' });
    expect(t.raw).toEqual([true, false]);
  });

  // Both answers hold the same stray keys, so only this check keeps an unseen "[A" out of the password.
  test.each([
    { name: 'an arrow key', keys: '\u001b[A' },
    { name: 'Tab', keys: '\t' },
    { name: 'Ctrl+U', keys: '\u0015' },
  ])('refuses a line with $name, and only once the line has ended', async ({ keys }) => {
    const t = terminal();
    const read = readPassword(false, t.input, t.output);
    t.type(`correct${keys} horse`);
    await new Promise((resolve) => setImmediate(resolve));
    // Still reading: what is typed after the key must not reach the shell.
    expect(t.raw).toEqual([true]);
    t.type(`\rcorrect${keys} horse\r`);
    await expect(read).rejects.toMatchObject({
      name: 'PasswordInputError',
      message: 'a key that types no character was pressed (an arrow key, Tab, ...); nothing was changed, start again',
    });
    expect(t.raw).toEqual([true, false]);
  });

  test('refuses when there is no terminal to ask at', async () => {
    await expect(readPassword(false, pipe('correct horse\n'), noOutput)).rejects.toMatchObject({
      message: 'there is no terminal to ask at; pipe the password and add --password-stdin',
    });
  });
});
