import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { AuditEntry, AuditService } from '../audit/audit-service.js';
import { AuthError, type AuthService, type RequestMeta } from '../auth/auth-service.js';
import type { AccessClaims } from '../auth/token-service.js';
import type { Config } from '../config.js';
import {
  DeployCredentialError,
  type DeployCredentialService,
  type DeployCredentialStatus,
} from '../deploy-credentials/deploy-credential-service.js';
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
    deployCredential: DeployCredentialStatus | undefined;
  }
  interface FastifyInstance {
    requireUser: preHandlerAsyncHookHandler;
    requireAdmin: preHandlerAsyncHookHandler;
    requireEditSession: preHandlerAsyncHookHandler;
    requireDeployCredential: preHandlerAsyncHookHandler;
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
  config: Pick<Config, 'tokenRateLimitPerMin' | 'editSessionRateLimitPerMin' | 'deployCredentialRateLimitPerMin'>;
  authService: AuthService;
  editSessionService: EditSessionService;
  deployCredentials: DeployCredentialService;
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

/**
 * Records refusals of signed-in users under one action. Any account can cause them, so each user gets a limited
 * number of rows a minute; past it the refusal stands and only its row is left out. Every recorder counts on its
 * own, so refusals of one kind cannot use up the rows of another. Needs @fastify/rate-limit registered first.
 */
export function denialRecorder(app: FastifyInstance, deps: Pick<AuthDeps, 'config' | 'audit'>, action: string) {
  const limit = app.createRateLimit({
    max: deps.config.tokenRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.user!.userId,
  });
  return async (req: FastifyRequest, entry: Pick<AuditEntry, 'projectId' | 'detail'>): Promise<void> => {
    const result = await limit(req);
    if (!result.isAllowed && result.isExceeded) return;
    await deps.audit.record({ userId: req.user!.userId, action, result: 'denied', ...requestMeta(req), ...entry });
  };
}

/**
 * Refuses an access token that is not from a recent password + OTP login; one from a refresh carries no login
 * time. Edit sessions and build tokens are issued behind it: a refresh token alone opens no source.
 */
export async function requireRecentLogin(
  user: AccessClaims,
  config: Pick<Config, 'editSessionLoginMaxAgeSec'>,
  recordDenial: (reason: string) => Promise<void>,
): Promise<void> {
  const ageSec = user.loginAt === undefined ? undefined : Math.floor(Date.now() / 1000) - user.loginAt;
  if (ageSec !== undefined && ageSec <= config.editSessionLoginMaxAgeSec) return;
  await recordDenial('reauth_required');
  throw new HttpError(401, 'REAUTH_REQUIRED');
}

// Needs @fastify/rate-limit registered first.
export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const { config, authService, editSessionService, deployCredentials, audit } = deps;
  app.decorateRequest('user', undefined);
  app.decorateRequest('editSession', undefined);
  app.decorateRequest('deployCredential', undefined);

  const requireUser: preHandlerAsyncHookHandler = async (req) => {
    const token = bearerToken(req);
    if (!token) throw new AuthError('INVALID_TOKEN');
    req.user = await authService.authenticate(token);
  };

  const recordDenial = denialRecorder(app, deps, 'admin.denied');
  const requireAdmin: preHandlerAsyncHookHandler = async function (req, reply) {
    await requireUser.call(this, req, reply);
    if (req.user?.role === 'admin') return;
    // The route's template, never the URL: ids and queries have not been validated yet.
    await recordDenial(req, { detail: { method: req.method, route: req.routeOptions.url } });
    throw new HttpError(403, 'FORBIDDEN');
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
  const bearerHash = (req: FastifyRequest) => createHash('sha256').update(bearerToken(req) ?? '').digest('base64url');
  const invalidLimit = app.createRateLimit({ max: config.tokenRateLimitPerMin, timeWindow: '1 minute' });
  const deniedLimit = app.createRateLimit({
    max: config.editSessionRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: bearerHash,
  });

  // Successful checks are not audited: a heartbeat every 30s per editor would flood the log.
  const requireEditSession: preHandlerAsyncHookHandler = async (req, reply) => {
    req.editSession = await validateEditSession(req, editSessionService, audit, (err) =>
      enforceLimit(err.code === 'INVALID' ? invalidLimit : deniedLimit, req, reply),
    );
    await enforceLimit(sessionLimit, req, reply);
  };

  // The same three buckets for deploy credentials. One server runs many apps behind one address, so an IP
  // bucket would fill up on status checks alone and a 429 would hide a revocation from them.
  const credentialLimit = app.createRateLimit({
    max: config.deployCredentialRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: (req) => `${req.deployCredential!.id}:${req.routeOptions.url}`,
  });
  const invalidCredentialLimit = app.createRateLimit({ max: config.tokenRateLimitPerMin, timeWindow: '1 minute' });
  const deniedCredentialLimit = app.createRateLimit({
    max: config.deployCredentialRateLimitPerMin,
    timeWindow: '1 minute',
    keyGenerator: bearerHash,
  });

  // Successful checks are not audited; the redeem route records its own success.
  const requireDeployCredential: preHandlerAsyncHookHandler = async (req, reply) => {
    try {
      const secret = bearerToken(req);
      if (!secret) throw new DeployCredentialError('INVALID');
      req.deployCredential = await deployCredentials.validate(secret);
    } catch (err) {
      if (err instanceof DeployCredentialError) {
        await enforceLimit(err.code === 'INVALID' ? invalidCredentialLimit : deniedCredentialLimit, req, reply);
        await recordCredentialDenial(req, audit, err);
      }
      throw err;
    }
    await enforceLimit(credentialLimit, req, reply);
  };

  app.decorate('requireUser', requireUser);
  app.decorate('requireAdmin', requireAdmin);
  app.decorate('requireEditSession', requireEditSession);
  app.decorate('requireDeployCredential', requireDeployCredential);
}

/** A refused secret on a machine route. No user is behind it, and an unknown one has no project either. */
export async function recordCredentialDenial(
  req: FastifyRequest,
  audit: AuditService,
  err: DeployCredentialError,
): Promise<void> {
  await audit.record({
    ...(err.projectId !== undefined && { projectId: err.projectId }),
    action: req.routeOptions.url?.endsWith('/redeem') ? 'deploy_credential.redeem' : 'deploy_credential.status',
    result: 'denied',
    ...requestMeta(req),
    detail: { ...(err.credentialId !== undefined && { credentialId: err.credentialId }), reason: err.code.toLowerCase() },
  });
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
