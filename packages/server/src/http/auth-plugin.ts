import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { AuthError, type AuthService, type RequestMeta } from '../auth/auth-service.js';
import type { AccessClaims } from '../auth/token-service.js';
import { HttpError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: AccessClaims | undefined;
  }
  interface FastifyInstance {
    requireUser: preHandlerAsyncHookHandler;
    requireAdmin: preHandlerAsyncHookHandler;
  }
}

const KNOWN_CLIENTS = new Set(['extension', 'cli', 'container']);
const BEARER = /^Bearer ([^\s]+)$/;

export function requestMeta(req: FastifyRequest): RequestMeta {
  const client = req.headers['x-schrodinger-client'];
  return { ip: req.ip, client: typeof client === 'string' && KNOWN_CLIENTS.has(client) ? client : 'unknown' };
}

export function registerAuth(app: FastifyInstance, auth: AuthService): void {
  app.decorateRequest('user', undefined);

  const requireUser: preHandlerAsyncHookHandler = async (req) => {
    const token = BEARER.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw new AuthError('INVALID_TOKEN');
    req.user = await auth.authenticate(token);
  };

  const requireAdmin: preHandlerAsyncHookHandler = async function (req, reply) {
    await requireUser.call(this, req, reply);
    if (req.user?.role !== 'admin') throw new HttpError(403, 'FORBIDDEN');
  };

  app.decorate('requireUser', requireUser);
  app.decorate('requireAdmin', requireAdmin);
}
