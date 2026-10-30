import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { AuditService } from '../audit/audit-service.js';
import { AuthError, type AuthService, type RequestMeta } from '../auth/auth-service.js';
import type { AccessClaims } from '../auth/token-service.js';
import {
  EditSessionError,
  type EditSessionService,
  type EditSessionStatus,
} from '../edit-sessions/edit-session-service.js';
import { HttpError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: AccessClaims | undefined;
    editSession: EditSessionStatus | undefined;
  }
  interface FastifyInstance {
    requireUser: preHandlerAsyncHookHandler;
    requireAdmin: preHandlerAsyncHookHandler;
    requireEditSession: preHandlerAsyncHookHandler;
  }
}

const KNOWN_CLIENTS = new Set(['extension', 'cli', 'container']);
const BEARER = /^Bearer ([^\s]+)$/;

export function requestMeta(req: FastifyRequest): RequestMeta {
  const client = req.headers['x-schrodinger-client'];
  return { ip: req.ip, client: typeof client === 'string' && KNOWN_CLIENTS.has(client) ? client : 'unknown' };
}

export function bearerToken(req: FastifyRequest): string | undefined {
  return BEARER.exec(req.headers.authorization ?? '')?.[1];
}

export interface AuthDeps {
  authService: AuthService;
  editSessionService: EditSessionService;
  audit: AuditService;
}

export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const { authService, editSessionService, audit } = deps;
  app.decorateRequest('user', undefined);
  app.decorateRequest('editSession', undefined);

  const requireUser: preHandlerAsyncHookHandler = async (req) => {
    const token = bearerToken(req);
    if (!token) throw new AuthError('INVALID_TOKEN');
    req.user = await authService.authenticate(token);
  };

  const requireAdmin: preHandlerAsyncHookHandler = async function (req, reply) {
    await requireUser.call(this, req, reply);
    if (req.user?.role !== 'admin') throw new HttpError(403, 'FORBIDDEN');
  };

  // Successful checks are not audited: a heartbeat every 30s per editor would flood the log.
  const requireEditSession: preHandlerAsyncHookHandler = async (req) => {
    req.editSession = await validateEditSession(req, editSessionService, audit);
  };

  app.decorate('requireUser', requireUser);
  app.decorate('requireAdmin', requireAdmin);
  app.decorate('requireEditSession', requireEditSession);
}

export async function validateEditSession(
  req: FastifyRequest,
  editSessionService: EditSessionService,
  audit: AuditService,
): Promise<EditSessionStatus> {
  try {
    const token = bearerToken(req);
    if (!token) throw new EditSessionError('INVALID');
    return await editSessionService.validate(token);
  } catch (err) {
    if (err instanceof EditSessionError) {
      await audit.record({
        ...(err.userId !== undefined && { userId: err.userId, projectId: err.projectId }),
        action: 'edit_session.auth',
        result: 'denied',
        ...requestMeta(req),
        detail: { reason: err.code.toLowerCase(), route: req.routeOptions.url },
      });
    }
    throw err;
  }
}
