import { deriveArtifactKey, zeroize } from '@sbuild/crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BuildTokenError } from '../../build-tokens/build-token-service.js';
import type { AppDeps } from '../../deps.js';
import { requestMeta } from '../auth-plugin.js';

const redeemBody = z.object({ token: z.string().min(1).max(256) });

export function registerBuildTokenRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { buildTokenService, keyService, projectService, audit, config } = deps;
  const tokenLimit = { config: { rateLimit: { max: config.tokenRateLimitPerMin, timeWindow: '1 minute' } } };

  app.post('/build-tokens/redeem', tokenLimit, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { token } = redeemBody.parse(req.body);
    const meta = requestMeta(req);
    const deny = async (err: BuildTokenError): Promise<never> => {
      await audit.record({
        userId: err.userId,
        projectId: err.projectId,
        action: 'build_token.redeem',
        result: 'denied',
        ...meta,
        detail: { reason: err.reason },
      });
      throw err;
    };

    const redeemed = await buildTokenService.redeem(token).catch((err: unknown) => {
      if (err instanceof BuildTokenError) return deny(err);
      throw err;
    });
    const owner = { userId: redeemed.userId, projectId: redeemed.projectId };
    const keys = await keyService.getReadableProjectKeys(owner.projectId);
    let nameKey: Buffer | undefined;
    const artifactKeys: Buffer[] = [];
    try {
      // After the key read: a disable, a member removal or a session revocation that committed after
      // the redeem's transaction is seen here, before any key leaves.
      if (!(await projectService.canAccessKeys(owner.projectId, owner.userId))) {
        await deny(new BuildTokenError('INVALID', 'access_revoked', owner));
      }
      if (!(await buildTokenService.sessionsCurrent(owner.userId, redeemed.sessionEpoch))) {
        await deny(new BuildTokenError('INVALID', 'sessions_revoked', owner));
      }
      const versions = keys.map((k) => k.version);
      if (redeemed.purpose === 'run') {
        // A run token opens sealed artifacts only: never a data key or the name key (M3-A design 5.4).
        const derived = keys.map((k) => {
          const key = deriveArtifactKey(k.key);
          artifactKeys.push(key);
          return { version: k.version, key: key.toString('base64'), status: k.status };
        });
        await audit.record({ ...owner, action: 'build_token.redeem', result: 'ok', ...meta, detail: { purpose: 'run', versions } });
        return { projectId: owner.projectId, purpose: 'run', artifactKeys: derived };
      }
      nameKey = await keyService.getNameKey(owner.projectId);
      await audit.record({
        ...owner,
        action: 'build_token.redeem',
        result: 'ok',
        ...meta,
        detail: { purpose: 'build', versions, nameKey: true },
      });
      return {
        projectId: owner.projectId,
        purpose: 'build',
        keys: keys.map((k) => ({ version: k.version, key: k.key.toString('base64'), status: k.status })),
        nameKey: nameKey.toString('base64'),
      };
    } finally {
      for (const k of keys) zeroize(k.key);
      for (const k of artifactKeys) zeroize(k);
      if (nameKey) zeroize(nameKey);
    }
  });
}
