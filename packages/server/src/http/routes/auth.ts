import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { requestMeta } from '../auth-plugin.js';
import { hasNoControlCharacters, NO_CONTROL_CHARACTERS } from '../validation.js';

const loginBody = z.object({
  email: z.string().min(1).max(320).trim().refine(hasNoControlCharacters, NO_CONTROL_CHARACTERS),
  password: z.string().min(1).max(1024),
  // Checked before the account is looked up: a code that cannot be right counts for nobody's lock.
  totp: z.string().max(16).transform((s) => s.replace(/\s/g, '')).pipe(z.string().regex(/^\d{6}$/, 'must be six digits')),
});

const refreshBody = z.object({ refreshToken: z.string().min(1).max(512) });

export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { authService, userService, config } = deps;
  const tokenLimit = { config: { rateLimit: { max: config.tokenRateLimitPerMin, timeWindow: '1 minute' } } };

  app.post(
    '/auth/login',
    { config: { rateLimit: { max: config.loginRateLimitPerMin, timeWindow: '1 minute' } } },
    async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      return authService.login(loginBody.parse(req.body), requestMeta(req));
    },
  );

  app.post('/auth/refresh', tokenLimit, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { refreshToken } = refreshBody.parse(req.body);
    return authService.refresh(refreshToken, requestMeta(req));
  });

  app.post('/auth/logout', tokenLimit, async (req, reply) => {
    const { refreshToken } = refreshBody.parse(req.body);
    await authService.logout(refreshToken, requestMeta(req));
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: app.requireUser }, async (req) => {
    const user = await userService.get(req.user!.userId);
    return { id: user.id, email: user.email, role: user.role };
  });
}
