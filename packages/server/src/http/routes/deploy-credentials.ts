import { zeroize } from '@sbuild/crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { DeployCredentialError, type CredentialActor } from '../../deploy-credentials/deploy-credential-service.js';
import { bearerToken, recordCredentialDenial, requestMeta } from '../auth-plugin.js';
import { projectParams, uuidParam } from './projects.js';

// The label goes into audit details and lists, so it cannot be an email address.
const createBody = z.strictObject({
  label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'must be 1-64 letters, digits, ".", "_" or "-"'),
  expiresInDays: z.number().int().min(1).max(365).default(90),
});
const credentialParams = projectParams.extend({ credentialId: uuidParam });

const actorOf = (req: FastifyRequest): CredentialActor => ({ userId: req.user!.userId, ...requestMeta(req) });

export function registerDeployCredentialRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { deployCredentials, keyService, audit } = deps;
  const admin = { preHandler: app.requireAdmin };
  // requireDeployCredential also applies the per-credential request limit.
  const machine = { preHandler: app.requireDeployCredential };

  app.post('/admin/projects/:id/deploy-credentials', admin, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id } = projectParams.parse(req.params);
    const body = createBody.parse(req.body);
    const made = await deployCredentials.create(
      { projectId: id, ...body, sessionEpoch: req.user!.sessionEpoch },
      actorOf(req),
    );
    return reply.code(201).send(made);
  });

  app.get('/admin/projects/:id/deploy-credentials', admin, async (req) => {
    const { id } = projectParams.parse(req.params);
    return deployCredentials.list(id);
  });

  app.post('/admin/projects/:id/deploy-credentials/:credentialId/revoke', admin, async (req, reply) => {
    const { id, credentialId } = credentialParams.parse(req.params);
    await deployCredentials.revoke(id, credentialId, actorOf(req));
    return reply.code(204).send();
  });

  // Opens sealed artifacts only: this file never touches a data key or the name key (M14 design 4.1).
  app.post('/deploy-credentials/current/redeem', machine, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id, projectId, expiresAt, expiresInSec } = req.deployCredential!;
    const keys = await keyService.getReadableArtifactKeys(projectId);
    try {
      // After the key read: a revocation that committed since the first check is seen here, before any key
      // leaves, and one still in flight is waited for.
      await deployCredentials.recordUse(bearerToken(req)!).catch(async (err: unknown) => {
        if (err instanceof DeployCredentialError) await recordCredentialDenial(req, audit, err);
        throw err;
      });
      await audit.record({
        projectId,
        action: 'deploy_credential.redeem',
        result: 'ok',
        ...requestMeta(req),
        detail: { credentialId: id, versions: keys.map((k) => k.version) },
      });
      return {
        projectId,
        purpose: 'run',
        artifactKeys: keys.map((k) => ({ version: k.version, key: k.key.toString('base64'), status: k.status })),
        expiresAt,
        expiresInSec,
      };
    } finally {
      for (const k of keys) zeroize(k.key);
    }
  });

  app.get('/deploy-credentials/current', machine, async (req) => {
    const { projectId, expiresAt, expiresInSec } = req.deployCredential!;
    return { projectId, expiresAt, expiresInSec };
  });
}
