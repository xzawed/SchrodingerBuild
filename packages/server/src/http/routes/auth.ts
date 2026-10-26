import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { requestMeta } from '../auth-plugin.js';

const loginBody = z.object({
  email: z.string().min(1).max(320),
  password: z.string().min(1).max(1024),
  totp: z.string().min(1).max(16),
});

const refreshBody = z.object({ refreshToken: z.string().min(1).max(512) });

export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { authService, userService, config } = deps;

  app.post(
    '/auth/login',
    { config: { rateLimit: { max: config.loginRateLimitPerMin, timeWindow: '1 minute' } } },
    async (req) => authService.login(loginBody.parse(req.body), requestMeta(req)),
  );

  app.post('/auth/refresh', async (req) => {
    const { refreshToken } = refreshBody.parse(req.body);
    return authService.refresh(refreshToken, requestMeta(req));
  });

  app.post('/auth/logout', async (req, reply) => {
    const { refreshToken } = refreshBody.parse(req.body);
    await authService.logout(refreshToken);
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: app.requireUser }, async (req) => {
    const user = await userService.get(req.user!.userId);
    return { id: user.id, email: user.email, role: user.role };
  });
}
