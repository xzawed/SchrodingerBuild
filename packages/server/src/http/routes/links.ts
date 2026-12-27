import formbody from '@fastify/formbody';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { MIN_PASSWORD_LENGTH } from '../../auth/password.js';
import type { AppDeps } from '../../deps.js';
import { EMAIL_CODE_RESEND_SEC, EMAIL_CODE_TTL_MIN } from '../../links/link-service.js';
import type { StepResult, WeakResult } from '../../links/recovery-service.js';
import { requestMeta } from '../auth-plugin.js';
import { logServerError, toHttpError } from '../errors.js';
import { html, HTML_CONTENT_TYPE, layout, LINK_PAGE_HEADERS, type SafeHtml, trustedMarkup } from '../pages/html.js';

// 32 random bytes in base64url. Only a value matching this is ever placed in a page (form actions).
const tokenParams = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const code = z.string().max(32).transform((s) => s.replace(/\s/g, ''));
const step = z.string().min(1).max(128);
const password = z.string().min(1).max(1024);
const totpVerifyBody = z.object({ password });
const totpCompleteBody = z.object({ step, code });
const passwordVerifyBody = z.object({ code });
const passwordCompleteBody = z.object({ step, password, confirm: z.string().max(1024) });
const inviteVerifyBody = z.object({ code });
const invitePasswordBody = z.object({ step, password, confirm: z.string().max(1024) });
const inviteCompleteBody = z.object({ step, code });

// Request input never reaches a page: forms are re-rendered from server values only (the
// validated token, step tokens returned by RecoveryService, remaining counts).

const errorLine = (message: string | undefined): SafeHtml => (message ? html`<p class="error">${message}</p>` : html``);
const noticeLine = (message: string | undefined): SafeHtml => (message ? html`<p>${message}</p>` : html``);
const retryMessage = (remaining: number): string => `확인에 실패했습니다. 남은 시도: ${remaining}회`;
const restartMessage = (remaining: number): string =>
  `진행 정보가 맞지 않거나 만료되었습니다. 처음부터 다시 진행하세요. 남은 시도: ${remaining}회`;
const weakMessage = `새 비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 하고, 두 입력이 같아야 합니다.`;
const codeSentNotice = `확인 코드를 메일로 보냈습니다. ${EMAIL_CODE_TTL_MIN}분 안에 입력하세요.`;
const codeAlreadySentNotice = '이미 보낸 확인 코드를 입력하세요. 메일이 오지 않았다면 잠시 뒤 코드를 다시 받으세요.';
const codeResentNotice = `새 확인 코드를 보냈습니다. ${EMAIL_CODE_TTL_MIN}분 안에 입력하세요.`;
const codeTooSoonMessage = `확인 코드는 ${EMAIL_CODE_RESEND_SEC / 60}분에 한 번만 다시 보낼 수 있습니다. 잠시 뒤 다시 시도하세요.`;

const invalidPage = layout(
  '유효하지 않은 링크',
  html`<p>링크가 만료되었거나 이미 사용되었거나 더 이상 쓸 수 없습니다.</p>
<p>관리자에게 새 링크를 요청하세요.</p>`,
);

const unlockForm = (action: string, windowMin: number): SafeHtml => html`<p>버튼을 누르면 잠금이 풀리고, ${windowMin}분 안에 비밀번호와 OTP 코드로 로그인할 수 있습니다.</p>
<form method="post" action="${action}">
<button type="submit">잠금 해제</button>
</form>`;

const currentPasswordForm = (action: string, error?: string): SafeHtml => html`<p>본인 확인을 위해 현재 비밀번호를 입력하세요.</p>
${errorLine(error)}
<form method="post" action="${action}">
<label for="password">현재 비밀번호</label>
<input id="password" type="password" name="password" autocomplete="current-password" required>
<button type="submit">확인</button>
</form>`;

const currentOtpForm = (action: string, error?: string): SafeHtml => html`<p>본인 확인을 위해 OTP 앱의 현재 코드를 입력하세요.</p>
${errorLine(error)}
<form method="post" action="${action}">
<label for="code">OTP 코드</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
<button type="submit">확인</button>
</form>`;

const newOtpForm = (stepToken: string, error?: string): SafeHtml => html`${errorLine(error)}
<form method="post" action="complete">
<input type="hidden" name="step" value="${stepToken}">
<label for="code">새 OTP 코드</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
<button type="submit">등록 완료</button>
</form>`;

const qrBody = (svg: string, manualKey: string, stepToken: string): SafeHtml => html`<p>OTP 앱으로 QR 코드를 스캔하세요. 이 화면은 한 번만 표시됩니다.</p>
<div class="qr">${trustedMarkup(svg)}</div>
<p>스캔할 수 없다면 이 키를 직접 입력하세요.</p>
<p><code>${manualKey}</code></p>
<p>등록한 뒤 앱에 표시된 코드를 입력하세요.</p>
${newOtpForm(stepToken)}`;

const newPasswordForm = (action: string, button: string, stepToken: string, error?: string): SafeHtml => html`<p>새 비밀번호를 입력하세요. ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.</p>
${errorLine(error)}
<form method="post" action="${action}">
<input type="hidden" name="step" value="${stepToken}">
<label for="password">새 비밀번호</label>
<input id="password" type="password" name="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<label for="confirm">새 비밀번호 확인</label>
<input id="confirm" type="password" name="confirm" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
<button type="submit">${button}</button>
</form>`;
const resetPasswordForm = (stepToken: string, error?: string): SafeHtml => newPasswordForm('complete', '변경', stepToken, error);
const invitePasswordForm = (stepToken: string, error?: string): SafeHtml => newPasswordForm('password', '다음', stepToken, error);

// `base` is `<token>/invite/` on the GET page and empty on pages under /links/<token>/invite/.
const emailCodeForm = (base: string, notice?: string, error?: string): SafeHtml => html`<p>초대받은 이메일로 보낸 6자리 확인 코드를 입력하세요.</p>
${noticeLine(notice)}
${errorLine(error)}
<form method="post" action="${base}verify">
<label for="code">확인 코드</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required>
<button type="submit">확인</button>
</form>
<form method="post" action="${base}resend">
<button type="submit">코드 다시 받기</button>
</form>`;

function send(reply: FastifyReply, statusCode: number, page: string): FastifyReply {
  return reply.code(statusCode).type(HTML_CONTENT_TYPE).send(page);
}

const sendInvalid = (reply: FastifyReply): FastifyReply => send(reply, 404, invalidPage);

const inviteTitle = '초대 수락';

const parseToken = (params: unknown): string | undefined => tokenParams.safeParse(params).data?.token;

export async function registerLinkRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const { links, recovery, config } = deps;

  // Encapsulated: form parsing, the security headers and the HTML error pages apply to link routes only.
  await app.register(async (scope) => {
    await scope.register(formbody);

    // One limiter for the whole scope, so every link route draws on the same per-IP budget. A
    // per-route `config.rateLimit` (even with a shared groupId) gets its own in-memory store.
    scope.addHook('onRequest', scope.rateLimit({ max: config.tokenRateLimitPerMin, timeWindow: '1 minute' }));

    scope.addHook('onSend', async (_req, reply, payload) => {
      void reply.headers(LINK_PAGE_HEADERS);
      return payload;
    });

    scope.setErrorHandler((err, req, reply) => {
      const { statusCode } = toHttpError(err);
      if (statusCode >= 500) logServerError(err, req);
      const [title, message] =
        statusCode === 429
          ? ['요청이 너무 많습니다', '잠시 뒤 다시 시도하세요.']
          : statusCode >= 500
            ? ['오류가 발생했습니다', '잠시 뒤 다시 시도하세요.']
            : ['잘못된 요청', '링크를 다시 열고 처음부터 진행하세요.'];
      void send(reply, statusCode, layout(title, html`<p>${message}</p>`));
    });

    // Never changes state (mail scanners prefetch links), except that an invite GET mails its code
    // (spec §4.2). HEAD runs this handler too and must stay side-effect free.
    scope.get('/links/:token', async (req, reply) => {
      const token = parseToken(req.params);
      const link = token ? await links.findActive(token) : undefined;
      if (!token || !link) return sendInvalid(reply);
      switch (link.purpose) {
        case 'unlock':
          return send(reply, 200, layout('계정 잠금 해제', unlockForm(`${token}/unlock`, config.unlockWindowMin)));
        case 'totp_reset':
          return send(reply, 200, layout('OTP 다시 등록', currentPasswordForm(`${token}/totp/verify`)));
        case 'password_reset':
          return send(reply, 200, layout('비밀번호 재설정', currentOtpForm(`${token}/password/verify`)));
        case 'invite': {
          const base = `${token}/invite/`;
          if (req.method === 'HEAD') return send(reply, 200, layout(inviteTitle, emailCodeForm(base)));
          const opened = await recovery.inviteOpen(token);
          if (opened.kind === 'invalid') return sendInvalid(reply);
          const notice = opened.resent ? codeSentNotice : codeAlreadySentNotice;
          return send(reply, 200, layout(inviteTitle, emailCodeForm(base, notice)));
        }
        default:
          return sendInvalid(reply);
      }
    });

    scope.post('/links/:token/unlock', async (req, reply) => {
      const token = parseToken(req.params);
      const result = token ? await recovery.unlock(token, requestMeta(req)) : 'invalid';
      if (result === 'invalid') return sendInvalid(reply);
      const body =
        result === 'done'
          ? html`<p>잠금이 해제되었습니다. ${config.unlockWindowMin}분 안에 비밀번호와 OTP 코드로 로그인하세요.</p>`
          : html`<p>이미 잠금이 풀려 있습니다. 비밀번호와 OTP 코드로 로그인하세요.</p>`;
      return send(reply, 200, layout('계정 잠금 해제', body));
    });

    const totpTitle = 'OTP 다시 등록';

    scope.post('/links/:token/totp/verify', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = totpVerifyBody.parse(req.body);
      const result = await recovery.totpVerifyPassword(token, body.password, requestMeta(req));
      if (result.kind === 'qr') return send(reply, 200, layout(totpTitle, qrBody(result.svg, result.manualKey, result.stepToken)));
      return sendTotpFailure(reply, result);
    });

    scope.post('/links/:token/totp/complete', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = totpCompleteBody.parse(req.body);
      const result = await recovery.totpComplete(token, body.step, body.code, requestMeta(req));
      if (result.kind === 'done') {
        return send(reply, 200, layout(totpTitle, html`<p>OTP를 다시 등록했습니다. 새 OTP 코드로 로그인하세요.</p>`));
      }
      if (result.kind === 'retry' && result.stepToken) {
        return send(reply, 400, layout(totpTitle, newOtpForm(result.stepToken, retryMessage(result.remaining))));
      }
      return sendTotpFailure(reply, result, restartMessage);
    });

    function sendTotpFailure(reply: FastifyReply, result: StepResult, message = retryMessage): FastifyReply {
      if (result.kind !== 'retry') return sendInvalid(reply);
      return send(reply, 400, layout(totpTitle, currentPasswordForm('verify', message(result.remaining))));
    }

    const passwordTitle = '비밀번호 재설정';

    scope.post('/links/:token/password/verify', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = passwordVerifyBody.parse(req.body);
      const result = await recovery.passwordVerifyTotp(token, body.code, requestMeta(req));
      if (result.kind === 'password_form') return send(reply, 200, layout(passwordTitle, resetPasswordForm(result.stepToken)));
      return sendPasswordFailure(reply, result);
    });

    scope.post('/links/:token/password/complete', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = passwordCompleteBody.parse(req.body);
      const result = await recovery.passwordComplete(token, body.step, body.password, body.confirm, requestMeta(req));
      if (result.kind === 'done') {
        return send(reply, 200, layout(passwordTitle, html`<p>비밀번호를 변경했습니다. 새 비밀번호로 로그인하세요.</p>`));
      }
      if (result.kind === 'weak') return send(reply, 400, layout(passwordTitle, resetPasswordForm(result.stepToken, weakMessage)));
      return sendPasswordFailure(reply, result, restartMessage);
    });

    function sendPasswordFailure(
      reply: FastifyReply,
      result: StepResult | WeakResult,
      message = retryMessage,
    ): FastifyReply {
      if (result.kind !== 'retry') return sendInvalid(reply);
      return send(reply, 400, layout(passwordTitle, currentOtpForm('verify', message(result.remaining))));
    }

    scope.post('/links/:token/invite/resend', async (req, reply) => {
      const token = parseToken(req.params);
      const result = token ? await recovery.inviteResend(token) : 'invalid';
      if (result === 'invalid') return sendInvalid(reply);
      if (result === 'too_soon') return send(reply, 429, layout(inviteTitle, emailCodeForm('', undefined, codeTooSoonMessage)));
      return send(reply, 200, layout(inviteTitle, emailCodeForm('', codeResentNotice)));
    });

    scope.post('/links/:token/invite/verify', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = inviteVerifyBody.parse(req.body);
      const result = await recovery.inviteVerifyCode(token, body.code, requestMeta(req));
      if (result.kind === 'password_form') return send(reply, 200, layout(inviteTitle, invitePasswordForm(result.stepToken)));
      return sendInviteFailure(reply, result);
    });

    scope.post('/links/:token/invite/password', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = invitePasswordBody.parse(req.body);
      const result = await recovery.invitePassword(token, body.step, body.password, body.confirm, requestMeta(req));
      if (result.kind === 'qr') return send(reply, 200, layout(inviteTitle, qrBody(result.svg, result.manualKey, result.stepToken)));
      if (result.kind === 'weak') return send(reply, 400, layout(inviteTitle, invitePasswordForm(result.stepToken, weakMessage)));
      return sendInviteFailure(reply, result, restartMessage);
    });

    scope.post('/links/:token/invite/complete', async (req, reply) => {
      const token = parseToken(req.params);
      if (!token) return sendInvalid(reply);
      const body = inviteCompleteBody.parse(req.body);
      const result = await recovery.inviteComplete(token, body.step, body.code, requestMeta(req));
      if (result.kind === 'done') {
        return send(reply, 200, layout(inviteTitle, html`<p>등록을 마쳤습니다. 비밀번호와 OTP 코드로 로그인하세요.</p>`));
      }
      if (result.kind === 'retry' && result.stepToken) {
        return send(reply, 400, layout(inviteTitle, newOtpForm(result.stepToken, retryMessage(result.remaining))));
      }
      return sendInviteFailure(reply, result, restartMessage);
    });

    // The flow restarts at the mail code; a used code is gone, so the page offers a new one.
    function sendInviteFailure(reply: FastifyReply, result: StepResult | WeakResult, message = retryMessage): FastifyReply {
      if (result.kind !== 'retry') return sendInvalid(reply);
      return send(reply, 400, layout(inviteTitle, emailCodeForm('', undefined, message(result.remaining))));
    }
  });
}
