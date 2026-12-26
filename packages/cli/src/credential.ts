import { constants } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { UsageError } from './args.js';
import { PromptCancelled, type Prompter } from './session.js';

// Reads the deploy credential of `sbuild run` (M14 design 5.5). No message carries the path or what was
// read: a secret typed where the path belongs would end up in a service's journal.

const SECRET = /^sbdc_[A-Za-z0-9_-]{43}$/;
const MAX_FILE_BYTES = 1024;

const MALFORMED = '배포 자격 증명의 형식이 올바르지 않습니다. sbdc_로 시작하는 48자 한 줄이어야 합니다';
const WINDOWS = 'Windows에서는 자격 증명 파일의 권한을 확인할 수 없어 --credential-file을 쓸 수 없습니다. --credential-stdin을 쓰세요';
const UNREADABLE = '자격 증명 파일을 열지 못했습니다. 파일이 있고, 읽을 수 있고, 심볼릭 링크가 아닌지 확인하세요';
const NO_INPUT = '표준입력에서 배포 자격 증명을 읽지 못했습니다';

const REFUSED = {
  'not-file': '자격 증명 파일이 일반 파일이 아닙니다',
  'too-big': '자격 증명 파일이 1 KiB를 넘습니다',
  owner: '자격 증명 파일의 소유자가 지금 사용자나 root가 아닙니다',
  mode: '자격 증명 파일을 다른 사용자가 읽을 수 있습니다. 권한을 0600이나 0400으로 바꾸세요',
} as const;

/** What the checks compare with; the command takes it from the process. */
export interface CredentialHost {
  platform: NodeJS.Platform;
  uid: number | undefined;
  /** systemd's CREDENTIALS_DIRECTORY. */
  credentialsDirectory: string | undefined;
}

/** The secret in `text`, which may end in one line break. */
export function parseCredential(text: string): string {
  const secret = text.replace(/\r?\n$/, '');
  if (!SECRET.test(secret)) throw new UsageError(MALFORMED);
  return secret;
}

/**
 * Whether only this user and root can read the file. `mode` is the permission bits; a POSIX ACL that lets
 * anyone else read shows up there as group bits. The one exception is the file systemd (255) hands to a
 * User= service: root:root 0440, where the group bit is the mask of the ACL that names the service's user.
 * A macOS ACL does not show in the mode, so one that lets another user read is not noticed there.
 */
export function credentialFileVerdict(
  file: { isFile: boolean; size: number; uid: number; gid: number; mode: number },
  dir: { path: string; uid: number },
  host: CredentialHost,
): 'ok' | 'not-file' | 'too-big' | 'owner' | 'mode' {
  if (!file.isFile) return 'not-file';
  if (file.size > MAX_FILE_BYTES) return 'too-big';
  if (file.uid !== 0 && file.uid !== host.uid) return 'owner';
  if ((file.mode & 0o077) === 0) return 'ok';
  const fromSystemd =
    host.credentialsDirectory !== undefined &&
    host.credentialsDirectory !== '' &&
    resolve(dir.path) === resolve(host.credentialsDirectory) &&
    dir.uid === 0 &&
    file.uid === 0 &&
    file.gid === 0 &&
    file.mode === 0o440;
  return fromSystemd ? 'ok' : 'mode';
}

export async function readCredentialFile(path: string, host: CredentialHost): Promise<string> {
  // Node's mode says nothing about a Windows ACL, so there is nothing to check there.
  if (host.platform === 'win32') throw new UsageError(WINDOWS);
  const refuse = (): never => {
    throw new UsageError(UNREADABLE);
  };
  // Opened once: the checks and the read use this descriptor. O_NONBLOCK, or a FIFO would wait for a writer.
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(refuse);
  try {
    const st = await fh.stat().catch(refuse);
    const dir = await stat(dirname(path)).catch(refuse);
    const verdict = credentialFileVerdict(
      { isFile: st.isFile(), size: st.size, uid: st.uid, gid: st.gid, mode: st.mode & 0o777 },
      { path: dirname(path), uid: dir.uid },
      host,
    );
    if (verdict !== 'ok') throw new UsageError(REFUSED[verdict]);
    return parseCredential(await readText(fh, refuse));
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** The file may have grown since the check, so the read has the limit too. */
async function readText(fh: FileHandle, refuse: () => never): Promise<string> {
  const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
  try {
    let length = 0;
    while (length < buf.length) {
      const { bytesRead } = await fh.read(buf, length, buf.length - length, length).catch(refuse);
      if (bytesRead === 0) return buf.toString('utf8', 0, length);
      length += bytesRead;
    }
    throw new UsageError(REFUSED['too-big']);
  } finally {
    buf.fill(0);
  }
}

/** The first line of stdin, hidden on a terminal. Stdin is closed afterwards; nothing else is read from it. */
export async function readCredentialStdin(prompter: Prompter, signal?: AbortSignal): Promise<string> {
  try {
    const line = await prompter.secret('Credential: ', signal).catch((err: unknown) => {
      if (signal?.aborted || err instanceof PromptCancelled) throw err;
      throw new UsageError(NO_INPUT);
    });
    return parseCredential(line);
  } finally {
    prompter.close();
  }
}
