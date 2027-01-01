import { zeroize } from '@sbuild/crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditEntry } from '../../audit/audit-service.js';
import type { AppDeps } from '../../deps.js';
import { KeyDestroyedError, KeyNotFoundError, type ProjectKey } from '../../keys/key-service.js';
import { denialRecorder, requestMeta } from '../auth-plugin.js';
import { HttpError } from '../errors.js';

// Path params are validated before any query: pg error messages can quote parameter values.
// Lowercased so id comparisons in handlers agree with Postgres' case-insensitive uuid equality.
export const uuidParam = z.uuid().transform((s) => s.toLowerCase());
export const projectParams = z.object({ id: uuidParam });
export const keyParams = projectParams.extend({
  version: z
    .string()
    .regex(/^[1-9]\d{0,9}$/, 'must be a positive integer')
    .transform(Number)
    .pipe(z.number().max(2_147_483_647)),
});

export const rekeyCompleteBody = z.object({ version: z.number().int().min(1).max(2_147_483_647) });
/** No body, `{}` or `{ purpose }`. A request without a body is a build token, as before M3-A. */
export const buildTokenIssueBody = z.object({ purpose: z.enum(['build', 'run']).optional() }).strict();

const forbidden = (): HttpError => new HttpError(403, 'FORBIDDEN');

export function registerProjectRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { projectService, keyService, buildTokenService, audit } = deps;
  const auth = { preHandler: app.requireUser };

  const auditFor = (req: FastifyRequest, projectId: string, action: string) => {
    const base = { userId: req.user!.userId, projectId, action, ...requestMeta(req) };
    return (result: AuditEntry['result'], detail?: Record<string, unknown>) =>
      audit.record({ ...base, result, ...(detail && { detail }) });
  };

  // Any account can ask for any project id, so a refusal goes through the action's limited recorder.
  const memberCheck = (action: string) => {
    const recordDenial = denialRecorder(app, deps, action);
    return async (req: FastifyRequest, projectId: string, detail?: Record<string, unknown>): Promise<void> => {
      if (await projectService.canAccessKeys(projectId, req.user!.userId)) return;
      await recordDenial(req, { projectId, detail: { ...detail, reason: 'not_member' } });
      throw forbidden();
    };
  };
  const requireReader = memberCheck('project.read');
  const requireKeyReader = memberCheck('key.fetch');
  const requireTokenIssuer = memberCheck('build_token.issue');
  const requireRekeyer = memberCheck('rekey.complete');

  async function fetchKey(req: FastifyRequest, projectId: string, version?: number): Promise<ProjectKey> {
    const record = auditFor(req, projectId, 'key.fetch');
    const asked = version === undefined ? {} : { version };
    const denied = (reason: string): Promise<void> => record('denied', { ...asked, reason });

    await requireKeyReader(req, projectId, asked);
    let key: ProjectKey;
    try {
      key =
        version === undefined
          ? await keyService.getActiveProjectKey(projectId)
          : await keyService.getProjectKey(projectId, version);
    } catch (err) {
      if (err instanceof KeyDestroyedError) await denied('destroyed');
      if (err instanceof KeyNotFoundError) await denied('not_found');
      throw err;
    }
    try {
      await requireKeyReader(req, projectId, asked);
      await record('ok', { version: key.version });
      return key;
    } catch (err) {
      zeroize(key.key);
      throw err;
    }
  }

  app.get('/projects', auth, async (req) => projectService.listForUser(req.user!.userId));

  app.get('/projects/:id', auth, async (req) => {
    const { id } = projectParams.parse(req.params);
    await requireReader(req, id);
    return projectService.get(id);
  });

  app.get('/projects/:id/keys/active', auth, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id } = projectParams.parse(req.params);
    const key = await fetchKey(req, id);
    try {
      return { version: key.version, key: key.key.toString('base64') };
    } finally {
      zeroize(key.key);
    }
  });

  app.get('/projects/:id/keys/:version', auth, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id, version } = keyParams.parse(req.params);
    const key = await fetchKey(req, id, version);
    try {
      return { version: key.version, key: key.key.toString('base64'), status: key.status };
    } finally {
      zeroize(key.key);
    }
  });

  app.post('/projects/:id/build-tokens', auth, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id } = projectParams.parse(req.params);
    const purpose = buildTokenIssueBody.parse(req.body ?? {}).purpose ?? 'build';
    await requireTokenIssuer(req, id, { purpose });
    const issued = await buildTokenService.issue(req.user!.userId, id, req.user!.sessionEpoch, purpose);
    await auditFor(req, id, 'build_token.issue')('ok', { purpose });
    return reply.code(201).send(issued);
  });

  app.post('/projects/:id/rekey-complete', auth, async (req, reply) => {
    const { id } = projectParams.parse(req.params);
    const { version } = rekeyCompleteBody.parse(req.body);
    // completeRekey decides again under its lock, and records a removal that came in between.
    await requireRekeyer(req, id, { version });
    await projectService.completeRekey(id, version, { userId: req.user!.userId, ...requestMeta(req) });
    return reply.code(204).send();
  });
}
