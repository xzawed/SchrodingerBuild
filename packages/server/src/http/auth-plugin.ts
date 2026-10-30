import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { AuditService } from '../audit/audit-service.js';
import { AuthError, type AuthService, type RequestMeta } from '../auth/auth-service.js';
import type { AccessClaims } from '../auth/token-service.js';
import type { Config } from '../config.js';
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
  config: Pick<Config, 'tokenRateLimitPerMin' | 'editSessionRateLimitPerMin'>;
  authService: AuthService;
  editSessionService: EditSessionService;
  audit: AuditService;
}

type Limiter = ReturnType<FastifyInstance['createRateLimit']>;

async function enforceLimit(limit: Limiter, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const result = await limit(req);
  if (!result.isAllowed && result.isExceeded) {
    void reply.header('retry-after', String(result.ttlInSeconds));
    throw new HttpError(429, 'RATE_LIMITED');
  }
}

// Needs @fastify/rate-limit registered first.
export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const { config, authService, editSessionService, audit } = deps;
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

  // Counted per session after validation, not per IP: developers behind one NAT share an address,
  // and keying on the raw bearer would give every made-up token a fresh bucket.
  const sessionLimit = app.createRateLimit({
    max: config.editSessionRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: (req) => `${req.editSession!.id}:${req.routeOptions.url}`,
  });
  // Rejected tokens are capped before they are audited. Unknown ones share one bucket per IP; once-valid
  // ones (revoked, expired, disabled, removed) get one bucket per token, since they exist in the database
  // and cannot be minted, and an IP bucket would let anyone behind the same NAT exhaust it.
  const invalidLimit = app.createRateLimit({ max: config.tokenRateLimitPerMin, timeWindow: '1 minute' });
  const deniedLimit = app.createRateLimit({
    max: config.editSessionRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: (req) => createHash('sha256').update(bearerToken(req) ?? '').digest('base64url'),
  });

  // Successful checks are not audited: a heartbeat every 30s per editor would flood the log.
  const requireEditSession: preHandlerAsyncHookHandler = async (req, reply) => {
    req.editSession = await validateEditSession(req, editSessionService, audit, (err) =>
      enforceLimit(err.code === 'INVALID' ? invalidLimit : deniedLimit, req, reply),
    );
    await enforceLimit(sessionLimit, req, reply);
  };

  app.decorate('requireUser', requireUser);
  app.decorate('requireAdmin', requireAdmin);
  app.decorate('requireEditSession', requireEditSession);
}

export async function validateEditSession(
  req: FastifyRequest,
  editSessionService: EditSessionService,
  audit: AuditService,
  onDenied?: (err: EditSessionError) => Promise<void>,
): Promise<EditSessionStatus> {
  try {
    const token = bearerToken(req);
    if (!token) throw new EditSessionError('INVALID');
    return await editSessionService.validate(token);
  } catch (err) {
    if (err instanceof EditSessionError) {
      await onDenied?.(err);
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
