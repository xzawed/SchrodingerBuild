import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../../deps.js';
import { denialRecorder, requestMeta, requireRecentLogin } from '../auth-plugin.js';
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
  const { projectService, buildTokenService, audit, config } = deps;
  const auth = { preHandler: app.requireUser };

  // Any account can ask for any project id, so a refusal goes through the action's limited recorder.
  const memberCheck =
    (recordDenial: ReturnType<typeof denialRecorder>) =>
    async (req: FastifyRequest, projectId: string, detail?: Record<string, unknown>): Promise<void> => {
      if (await projectService.canAccessKeys(projectId, req.user!.userId)) return;
      await recordDenial(req, { projectId, detail: { ...detail, reason: 'not_member' } });
      throw forbidden();
    };
  const requireReader = memberCheck(denialRecorder(app, deps, 'project.read'));
  const recordIssueDenial = denialRecorder(app, deps, 'build_token.issue');
  const requireTokenIssuer = memberCheck(recordIssueDenial);
  const requireRekeyer = memberCheck(denialRecorder(app, deps, 'rekey.complete'));

  app.get('/projects', auth, async (req) => projectService.listForUser(req.user!.userId));

  app.get('/projects/:id', auth, async (req) => {
    const { id } = projectParams.parse(req.params);
    await requireReader(req, id);
    return projectService.get(id);
  });

  app.post('/projects/:id/build-tokens', auth, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id } = projectParams.parse(req.params);
    const purpose = buildTokenIssueBody.parse(req.body ?? {}).purpose ?? 'build';
    const user = req.user!;
    await requireRecentLogin(user, config, (reason) => recordIssueDenial(req, { projectId: id, detail: { purpose, reason } }));
    await requireTokenIssuer(req, id, { purpose });
    const issued = await buildTokenService.issue(user.userId, id, user.sessionEpoch, purpose);
    await audit.record({
      userId: user.userId,
      projectId: id,
      action: 'build_token.issue',
      result: 'ok',
      ...requestMeta(req),
      detail: { purpose },
    });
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
