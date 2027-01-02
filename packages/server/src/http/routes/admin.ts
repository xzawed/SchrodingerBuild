import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx } from '../../db/pool.js';
import type { AppDeps } from '../../deps.js';
import type { AuditActor } from '../../projects/project-service.js';
import { requestMeta } from '../auth-plugin.js';
import { HttpError } from '../errors.js';
import { hasNoControlCharacters, NO_CONTROL_CHARACTERS } from '../validation.js';
import { keyParams, projectParams, uuidParam } from './projects.js';

const userParams = z.object({ id: uuidParam });
const memberParams = projectParams.extend({ userId: uuidParam });

// Strict: a password (or anything else) sent by an old client is refused, not silently dropped.
const createUserBody = z.strictObject({
  email: z.string().trim().max(320).pipe(z.email()),
  role: z.enum(['admin', 'developer']),
});
const createProjectBody = z.object({
  name: z.string().trim().min(1).max(200).refine(hasNoControlCharacters, NO_CONTROL_CHARACTERS),
});
const addMemberBody = z.object({ userId: uuidParam });
// No body, `{}` or `{ force }`. An unknown field is refused, not ignored.
const destroyKeyBody = z.strictObject({ force: z.boolean().optional() });

const MAX_AUDIT_ID = 2n ** 63n - 1n;

const auditQuery = z.object({
  limit: z
    .string()
    .regex(/^[1-9]\d{0,3}$/, 'must be an integer from 1 to 1000')
    .transform(Number)
    .pipe(z.number().max(1000))
    .default(100),
  since: z.iso
    .datetime({ offset: true })
    .transform((s) => new Date(s))
    .optional(),
  // A bigserial id, kept as text: it can be larger than a JavaScript number holds exactly.
  before: z
    .string()
    .refine((s) => /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= MAX_AUDIT_ID, 'must be an audit id')
    .optional(),
  action: z
    .string()
    .max(64)
    .regex(/^[a-z_]+(\.[a-z_]+)*$/, 'must be an action name')
    .optional(),
});

const actorOf = (req: FastifyRequest): AuditActor & { userId: string } => ({
  userId: req.user!.userId,
  ...requestMeta(req),
});

export function registerAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { userService, authService, projectService, keyService, links, lockout, pool, audit, deployCredentials } = deps;
  const admin = { preHandler: app.requireAdmin };

  app.get('/admin/users', admin, async () => userService.list());

  for (const kind of ['totp', 'password'] as const) {
    app.post(`/admin/users/:id/${kind}/reset`, admin, async (req, reply) => {
      const { id } = userParams.parse(req.params);
      const issued = await userService.resetCredential(id, kind, { links, auth: authService, actor: actorOf(req) });
      return reply.header('cache-control', 'no-store').send(issued);
    });
  }

  app.post('/admin/users/:id/enable', admin, async (req, reply) => {
    const { id } = userParams.parse(req.params);
    await userService.enable(id, actorOf(req));
    return reply.code(204).send();
  });

  app.post('/admin/users/:id/unlock', admin, async (req, reply) => {
    const { id } = userParams.parse(req.params);
    await withTx(pool, (c) => lockout.unlock(c, id, 'admin', actorOf(req)));
    return reply.code(204).send();
  });

  app.post('/admin/users', admin, async (req, reply) => {
    const body = createUserBody.parse(req.body);
    const created = await userService.invite(body, links, actorOf(req));
    return reply.code(201).header('cache-control', 'no-store').send(created);
  });

  app.post('/admin/users/:id/disable', admin, async (req) => {
    const { id } = userParams.parse(req.params);
    if (id === req.user!.userId) throw new HttpError(400, 'CANNOT_DISABLE_SELF');
    return userService.disable(id, {
      auth: authService,
      projects: projectService,
      links,
      credentials: deployCredentials,
      actor: actorOf(req),
    });
  });

  app.post('/admin/users/:id/invite', admin, async (req, reply) => {
    const { id } = userParams.parse(req.params);
    if (id === req.user!.userId) throw new HttpError(400, 'CANNOT_REINVITE_SELF');
    const issued = await userService.reinvite(id, { links, auth: authService, actor: actorOf(req) });
    return reply.header('cache-control', 'no-store').send(issued);
  });

  app.post('/admin/users/:id/sessions/revoke', admin, async (req) => {
    const { id } = userParams.parse(req.params);
    await userService.get(id);
    // revokeAllSessions writes no row itself: its other callers record one with their own reason.
    return withTx(pool, async (c) => {
      const counts = await authService.revokeAllSessions(id, c);
      await audit.record(
        {
          ...actorOf(req),
          action: 'session.revoke',
          result: 'ok',
          detail: { targetUserId: id, ...counts, reason: 'admin' },
        },
        c,
      );
      return { revoked: counts.revoked };
    });
  });

  app.get('/admin/projects', admin, async () => projectService.listAll());

  app.get('/admin/projects/:id/members', admin, async (req) => {
    const { id } = projectParams.parse(req.params);
    return projectService.listMembers(id);
  });

  app.post('/admin/projects', admin, async (req, reply) => {
    const { name } = createProjectBody.parse(req.body);
    const id = await projectService.create(name, actorOf(req));
    return reply.code(201).send({ id });
  });

  app.post('/admin/projects/:id/members', admin, async (req, reply) => {
    const { id } = projectParams.parse(req.params);
    const { userId } = addMemberBody.parse(req.body);
    await projectService.addMember(id, userId, actorOf(req));
    return reply.code(204).send();
  });

  app.delete('/admin/projects/:id/members/:userId', admin, async (req) => {
    const { id, userId } = memberParams.parse(req.params);
    return projectService.removeMember(id, userId, actorOf(req));
  });

  app.post('/admin/projects/:id/keys/rotate', admin, async (req) => {
    const { id } = projectParams.parse(req.params);
    return { version: await projectService.rotateKey(id, actorOf(req)) };
  });

  app.post('/admin/projects/:id/keys/:version/destroy', admin, async (req, reply) => {
    const { id, version } = keyParams.parse(req.params);
    const { force } = destroyKeyBody.parse(req.body ?? {});
    await keyService.destroyProjectKey(id, version, actorOf(req), { force });
    return reply.code(204).send();
  });

  app.post('/admin/master-key/rotate', admin, async (req) => {
    const { rewrapped } = await keyService.rotateMasterKey(actorOf(req));
    return { rewrapped };
  });

  // Three transactions, and each records its own row: one that fails leaves the earlier ones done and
  // recorded, and calling again finishes the rest.
  app.post('/admin/root-key/rewrap', admin, async (req) => {
    const actor = actorOf(req);
    const rewrapped = await keyService.rewrapMasterKeysWithCurrentRoot(actor);
    const resealed = await userService.resealSecrets(actor);
    const resealedPending = await links.resealSecrets(actor);
    return { rewrapped, resealed, resealedPending };
  });

  app.get('/admin/audit', admin, async (req) => audit.list(auditQuery.parse(req.query)));
}
