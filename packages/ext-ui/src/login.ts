// The local window's login, and the end of the edit session it left stored: which server is sent what. No vscode, so the
// tests can load it.
import { zeroize } from '@sbuild/crypto';
import { ApiError, NetworkError, type ServerClient } from '@sbuild/edit-client';
import type { UiContext } from './extension.js';
import { loginErrorNotice } from './notices.js';
import { BUTTONS } from './prompt-ids.js';
import { serverOrigin, type TokenStore } from './secrets.js';
import { serverConfirmedKey } from './state-keys.js';

const PREFIX = 'SchrodingerBuild: ';

export type LoginContext = Pick<UiContext, 'ext' | 'state' | 'tokens' | 'prompts'>;

/**
 * A login box names the server the answer goes to, its host in the ASCII form the request uses. In both lines: a long
 * title can be cut, and the text of a refused answer takes the prompt's place.
 */
export function loginBox(step: 1 | 2 | 3, what: string, server: string): { title: string; prompt: string } {
  const { host } = new URL(server);
  return { title: `SchrodingerBuild 로그인 (${step}/3): ${host}`, prompt: `${what} (서버 ${host})` };
}

export function confirmServerText(origin: string, projectId: string): { message: string; detail: string } {
  return {
    message: `${PREFIX}이 편집기 프로필에서 이 프로젝트의 로그인에 쓴다고 아직 확인하지 않은 서버 주소입니다. 이 주소로 로그인할까요?`,
    detail: `서버: ${origin}\n프로젝트: ${projectId}\n\n계속하면 입력하는 이메일, 비밀번호, OTP를 이 주소로 보냅니다. 관리자에게 받은 주소와 다르면 취소하세요.`,
  };
}

/**
 * Whether a login of the project may go to `server`: asked once per project and origin in an editor profile. An address
 * the user has just typed needs no question. Only the project and the origin are remembered, and nothing after a stop.
 */
export async function confirmServer(ctx: LoginContext, server: string, projectId: string, opts: { typed?: boolean } = {}): Promise<boolean> {
  const origin = serverOrigin(server);
  const key = serverConfirmedKey(projectId, origin);
  if (ctx.ext.globalState.get(key) === true) return true;
  if (opts.typed !== true) {
    const { proceed } = BUTTONS.serverConfirm;
    const { message, detail } = confirmServerText(origin, projectId);
    if ((await ctx.prompts.message('serverConfirm', 'warn', message, { modal: true, detail }, proceed)) !== proceed) return false;
  }
  // A record that could not be stored only asks once more.
  await ctx.state.write([[key, true]]).catch(() => {});
  return true;
}

export function tokenCheckFailed(ctx: Pick<UiContext, 'prompts'>, err: unknown): void {
  const text = err instanceof NetworkError ? loginErrorNotice(err) : `편집을 시작하지 못했습니다(${err instanceof ApiError ? err.code : 'UNKNOWN'}).`;
  void ctx.prompts.message('tokenCheckFailed', 'error', PREFIX + text, undefined);
}

/**
 * Valid edit session token for the clone: the stored one if it is this server's and still accepted, else a new login.
 * `confirmed`: this start has already asked about the server, whether or not the answer could be stored.
 */
export async function obtainToken(
  ctx: LoginContext,
  client: ServerClient,
  projectId: string,
  cloneId: string,
  opts: { confirmed?: boolean } = {},
): Promise<string | undefined> {
  const server = client.baseUrl;
  const stored = await ctx.tokens.read(projectId, cloneId, server);
  if (stored?.token !== undefined) {
    try {
      await client.heartbeat(stored.token);
      return stored.token;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        tokenCheckFailed(ctx, err);
        return undefined;
      }
    }
  }
  if (opts.confirmed !== true && !(await confirmServer(ctx, server, projectId))) return undefined;
  // Refused by this server, or another server's, which this one is not sent.
  if (stored !== undefined) await ctx.tokens.delete(projectId, cloneId);

  const email = await ctx.prompts.input('email', { ...loginBox(1, '이메일', server), ignoreFocusOut: true });
  if (!email) return undefined;
  const password = await ctx.prompts.input('password', { ...loginBox(2, '비밀번호', server), password: true, ignoreFocusOut: true });
  if (!password) return undefined;
  const totp = await ctx.prompts.input('otp', {
    ...loginBox(3, 'OTP 6자리', server),
    ignoreFocusOut: true,
    validateInput: (v) => (/^\d{6}$/.test(v.trim()) ? undefined : 'OTP는 숫자 6자리입니다.'),
  });
  if (!totp) return undefined;

  let refreshToken: string | undefined;
  try {
    const login = await client.login(email.trim(), password, totp.trim());
    refreshToken = login.refreshToken;
    const issued = await client.issueEditSession(login.accessToken, projectId, cloneId);
    // The container window fetches the keys again; none are kept here.
    zeroize(issued.dek.key);
    zeroize(issued.nameKey);
    await ctx.tokens.store(projectId, cloneId, server, issued.token);
    return issued.token;
  } catch (err) {
    void ctx.prompts.message('loginFailed', 'error', PREFIX + loginErrorNotice(err), undefined);
    return undefined;
  } finally {
    // The login tokens served only the issuance; revoke the refresh token family right away.
    if (refreshToken !== undefined) await client.logout(refreshToken).catch(() => {});
  }
}

export const SESSION_NOT_ENDED_TEXT =
  '이 PC에 저장한 편집 세션 토큰은 지웠지만, 서버의 편집 세션은 끝내지 못했습니다. 그 세션은 만료될 때까지 서버에 남습니다. 바로 끝내야 하면 관리자에게 세션 폐기를 요청하세요.';

/**
 * Ends the clone's stored edit session, at its server and on this PC. `client` is undefined without a usable address.
 * 'ended' includes a 401: the session was over already. 'left': the server did not end it, or the token is another
 * server's and was not sent.
 * The token is deleted in every case.
 */
export async function endStoredSession(
  tokens: TokenStore,
  projectId: string,
  cloneId: string,
  client: ServerClient | undefined,
): Promise<'none' | 'ended' | 'left'> {
  const stored = await tokens.read(projectId, cloneId, client?.baseUrl);
  if (stored === undefined) return 'none';
  let ended = false;
  if (client !== undefined && stored.token !== undefined) {
    ended = await client.endEditSession(stored.token).then(
      () => true,
      (err: unknown) => err instanceof ApiError && err.status === 401,
    );
  }
  await tokens.delete(projectId, cloneId);
  return ended ? 'ended' : 'left';
}
