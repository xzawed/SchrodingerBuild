import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuditRowNotFoundError } from '../audit/audit-service.js';
import { AuthError } from '../auth/auth-service.js';
import { BuildTokenError } from '../build-tokens/build-token-service.js';
import {
  DeployCredentialError,
  DeployCredentialLimitError,
  DeployCredentialNotFoundError,
} from '../deploy-credentials/deploy-credential-service.js';
import { EditSessionError, SessionEpochError } from '../edit-sessions/edit-session-service.js';
import { KeyActiveError, KeyDestroyedError, KeyNotFoundError, RekeyRequiredError } from '../keys/key-service.js';
import {
  MemberNotFoundError,
  ProjectAccessDeniedError,
  ProjectExistsError,
  ProjectNotFoundError,
  RekeyInProgressError,
  RekeyLeaseRequiredError,
  RekeyStaleError,
} from '../projects/project-service.js';
import { CredentialMissingError, EmailTakenError, UserDisabledError, UserNotFoundError } from '../users/user-service.js';

export interface ErrorBody {
  error: string;
  message?: string;
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly detail: string | undefined;

  constructor(statusCode: number, code: string, detail?: string) {
    super(detail ?? code);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.detail = detail;
  }
}

// Fastify's own 4xx errors (bad JSON, wrong content type, ...) carry messages that can quote
// the request body, so only the status is passed on.
const CLIENT_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

function describeZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : 'body'}: ${i.message}`).join('; ');
}

export function toHttpError(err: unknown): { statusCode: number; body: ErrorBody } {
  if (err instanceof HttpError) {
    const body: ErrorBody = { error: err.code };
    if (err.detail !== undefined) body.message = err.detail;
    return { statusCode: err.statusCode, body };
  }
  if (err instanceof AuthError) return { statusCode: 401, body: { error: err.code } };
  // The same answer authenticate gives a token from before the revocation.
  if (err instanceof SessionEpochError) return { statusCode: 401, body: { error: 'INVALID_TOKEN' } };
  if (err instanceof BuildTokenError) return { statusCode: 401, body: { error: `BUILD_TOKEN_${err.code}` } };
  if (err instanceof EditSessionError) return { statusCode: 401, body: { error: `EDIT_SESSION_${err.code}` } };
  if (err instanceof DeployCredentialError) return { statusCode: 401, body: { error: `DEPLOY_CREDENTIAL_${err.code}` } };
  if (err instanceof z.ZodError) return { statusCode: 400, body: { error: 'BAD_REQUEST', message: describeZodError(err) } };
  if (err instanceof AuditRowNotFoundError) {
    return { statusCode: 400, body: { error: 'BAD_REQUEST', message: `before: ${err.message}` } };
  }
  if (
    err instanceof KeyNotFoundError ||
    err instanceof UserNotFoundError ||
    err instanceof ProjectNotFoundError ||
    err instanceof MemberNotFoundError ||
    err instanceof DeployCredentialNotFoundError
  ) {
    return { statusCode: 404, body: { error: 'NOT_FOUND' } };
  }
  if (err instanceof ProjectAccessDeniedError) return { statusCode: 403, body: { error: 'FORBIDDEN' } };
  if (err instanceof RekeyStaleError) return { statusCode: 409, body: { error: 'REKEY_STALE' } };
  if (err instanceof RekeyInProgressError) return { statusCode: 409, body: { error: 'REKEY_IN_PROGRESS' } };
  if (err instanceof RekeyLeaseRequiredError) return { statusCode: 409, body: { error: 'REKEY_LEASE_REQUIRED' } };
  if (err instanceof DeployCredentialLimitError) return { statusCode: 409, body: { error: 'DEPLOY_CREDENTIAL_LIMIT' } };
  if (err instanceof KeyActiveError) return { statusCode: 409, body: { error: 'KEY_ACTIVE' } };
  if (err instanceof RekeyRequiredError) return { statusCode: 409, body: { error: 'REKEY_REQUIRED' } };
  if (err instanceof EmailTakenError) return { statusCode: 409, body: { error: 'EMAIL_TAKEN' } };
  if (err instanceof UserDisabledError) return { statusCode: 409, body: { error: 'USER_DISABLED' } };
  if (err instanceof CredentialMissingError) return { statusCode: 409, body: { error: 'USE_REINVITE' } };
  if (err instanceof ProjectExistsError) return { statusCode: 409, body: { error: 'PROJECT_EXISTS' } };
  if (err instanceof KeyDestroyedError) return { statusCode: 410, body: { error: 'KEY_DESTROYED' } };
  const statusCode = (err as Partial<FastifyError> | null)?.statusCode;
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    return { statusCode, body: { error: CLIENT_ERROR_CODES[statusCode] ?? 'BAD_REQUEST' } };
  }
  return { statusCode: 500, body: { error: 'INTERNAL' } };
}

export function logServerError(err: unknown, req: FastifyRequest): void {
  // pg errors can reference the client, which holds the connection password: log a few fields only.
  const e = err as Partial<Error> & { code?: unknown };
  req.log.error({ errName: e?.name, errCode: e?.code, errStack: e?.stack }, 'request failed');
}

export function errorHandler(err: unknown, req: FastifyRequest, reply: FastifyReply): void {
  const { statusCode, body } = toHttpError(err);
  if (statusCode >= 500) logServerError(err, req);
  void reply.code(statusCode).send(body);
}
