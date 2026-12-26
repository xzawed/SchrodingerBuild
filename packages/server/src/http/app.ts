import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppDeps } from '../deps.js';
import { registerAuth } from './auth-plugin.js';
import { errorHandler, HttpError } from './errors.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBuildTokenRoutes } from './routes/build-tokens.js';
import { registerDeployCredentialRoutes } from './routes/deploy-credentials.js';
import { registerEditSessionRoutes } from './routes/edit-sessions.js';
import { registerLinkRoutes } from './routes/links.js';
import { registerProjectRoutes } from './routes/projects.js';

export interface BuildAppOptions {
  logger?: false | { level?: string; stream?: { write(line: string): void } };
}

const LOG_REDACT = ['req.headers.authorization', 'req.headers.cookie', 'req.body', 'body'];

const LINK_TOKEN_IN_URL = /(\/links\/)[^/?#]*/gi;
// A link token is 43 base64url characters; this also catches one outside the first /links/ segment.
const TOKEN_LIKE = /[A-Za-z0-9_-]{43,}/g;

export function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(LINK_TOKEN_IN_URL, '$1[redacted]').replace(TOKEN_LIKE, '[redacted]');
}

// Fastify's default request serializer, with the link token taken out of the URL.
function serializeRequest(req: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number } | null;
}) {
  const version = req.headers?.['accept-version'];
  return {
    method: req.method,
    url: redactUrl(req.url),
    version: typeof version === 'string' ? version : undefined,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

function fastifyTrustProxy(trustProxy: AppDeps['config']['trustProxy']): boolean | string[] | ((addr: string, i: number) => boolean) {
  if (typeof trustProxy !== 'number') return trustProxy;
  // Fastify treats a numeric trustProxy as "trust nothing". Hop counts are only safe when the
  // server is reachable solely through the proxy chain; a direct client could otherwise spoof XFF.
  const hops = trustProxy;
  return (_addr, i) => i < hops;
}

export async function buildApp(deps: AppDeps, opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const { config, pool } = deps;
  const logger = opts.logger ?? { level: 'info' };
  const app = Fastify({
    trustProxy: fastifyTrustProxy(config.trustProxy),
    logger: logger && {
      ...logger,
      redact: { paths: LOG_REDACT, censor: '[redacted]' },
      serializers: { req: serializeRequest },
    },
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send({ error: 'NOT_FOUND' });
  });

  if (config.requireHttps) {
    app.addHook('onRequest', async (req) => {
      if (req.routeOptions.url !== '/healthz' && req.protocol !== 'https') {
        throw new HttpError(400, 'HTTPS_REQUIRED');
      }
    });
  }

  await app.register(rateLimit, { global: false });
  registerAuth(app, deps);

  app.get('/healthz', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });
  registerAuthRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerBuildTokenRoutes(app, deps);
  registerEditSessionRoutes(app, deps);
  registerDeployCredentialRoutes(app, deps);
  registerAdminRoutes(app, deps);
  await registerLinkRoutes(app, deps);

  return app;
}
