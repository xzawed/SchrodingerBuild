import { zeroize } from '@sbuild/crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditEntry } from '../../audit/audit-service.js';
import type { AppDeps } from '../../deps.js';
import { EditSessionError, SessionEpochError, type EditSessionStatus } from '../../edit-sessions/edit-session-service.js';
import { KeyDestroyedError, KeyNotFoundError, type ProjectKey } from '../../keys/key-service.js';
import { ProjectAccessDeniedError } from '../../projects/project-service.js';
import { requestMeta, validateEditSession } from '../auth-plugin.js';
import { HttpError } from '../errors.js';
import { keyParams, projectParams, rekeyCompleteBody, uuidParam } from './projects.js';

const issueBody = z.strictObject({ cloneId: uuidParam });
const versionParams = z.object({ version: keyParams.shape.version });

const forbidden = (): HttpError => new HttpError(403, 'FORBIDDEN');
const b64 = (key: Buffer): string => key.toString('base64');

export function registerEditSessionRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { editSessionService, keyService, projectService, audit, config } = deps;

  const issueOpts = {
    preHandler: app.requireUser,
    config: { rateLimit: { max: config.tokenRateLimitPerMin, timeWindow: '1 minute' } },
  };
  // requireEditSession also applies the per-session request limit.
  const sessionOpts = { preHandler: app.requireEditSession };

  const sessionAudit = (req: FastifyRequest, action: string) => {
    const s = req.editSession!;
    const base = { userId: s.userId, projectId: s.projectId, action, ...requestMeta(req) };
    return (result: AuditEntry['result'], detail: Record<string, unknown>) => audit.record({ ...base, result, detail });
  };

  // Keys are read before the session is checked again, so a disable or member removal that
  // commits in between is seen by the second check: the same reasoning as fetchKey in projects.ts.
  async function releaseKeys(req: FastifyRequest, keys: Buffer[]): Promise<EditSessionStatus> {
    try {
      return await validateEditSession(req, editSessionService, audit);
    } catch (err) {
      for (const k of keys) zeroize(k);
      throw err;
    }
  }

  app.post('/projects/:id/edit-sessions', issueOpts, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { id } = projectParams.parse(req.params);
    const { cloneId } = issueBody.parse(req.body);
    const user = req.user!;
    const meta = requestMeta(req);
    const record = (action: string, result: AuditEntry['result'], detail: Record<string, unknown>) =>
      audit.record({ userId: user.userId, projectId: id, action, result, ...meta, detail });

    const loginAgeSec = user.loginAt === undefined ? undefined : Math.floor(Date.now() / 1000) - user.loginAt;
    if (loginAgeSec === undefined || loginAgeSec > config.editSessionLoginMaxAgeSec) {
      await record('edit_session.issue', 'denied', { reason: 'reauth_required' });
      throw new HttpError(401, 'REAUTH_REQUIRED');
    }

    const { token, session } = await editSessionService
      .issue(user.userId, id, cloneId, user.sessionEpoch)
      .catch(async (err: unknown) => {
        if (err instanceof ProjectAccessDeniedError) await record('edit_session.issue', 'denied', { reason: 'not_member' });
        if (err instanceof SessionEpochError) {
          await record('edit_session.issue', 'denied', { reason: 'sessions_revoked' });
        }
        throw err;
      });

    let dek: ProjectKey | undefined;
    let nameKey: Buffer | undefined;
    try {
      dek = await keyService.getActiveProjectKey(id);
      nameKey = await keyService.getNameKey(id);
      const status = await editSessionService.validate(token).catch(async (err: unknown) => {
        if (!(err instanceof EditSessionError)) throw err;
        await record('edit_session.issue', 'denied', { reason: err.code.toLowerCase() });
        throw forbidden();
      });
      // A rotation that committed after the key read would leave the client on a readonly DEK.
      // Fetch the version the check saw, not the active one: a removal after the check rotates again.
      if (status.activeVersion !== dek.version) {
        zeroize(dek.key);
        dek = undefined;
        // That version can be destroyed in between too. The client asks again and gets the new one.
        dek = await keyService.getProjectKey(id, status.activeVersion).catch(async (err: unknown) => {
          if (err instanceof KeyDestroyedError) await record('edit_session.issue', 'denied', { reason: 'key_destroyed' });
          throw err;
        });
      }
      await record('edit_session.issue', 'ok', { editSessionId: session.id, cloneId, version: dek.version });
      await record('key.fetch', 'ok', { version: dek.version, nameKey: true, via: 'edit_session' });
      return reply.code(201).send({
        token,
        expiresAt: status.expiresAt,
        expiresInSec: status.expiresInSec,
        dek: { version: dek.version, key: b64(dek.key) },
        nameKey: b64(nameKey),
      });
    } catch (err) {
      await editSessionService.end(session.id);
      throw err;
    } finally {
      if (dek) zeroize(dek.key);
      if (nameKey) zeroize(nameKey);
    }
  });

  app.post('/edit-sessions/current/heartbeat', sessionOpts, async (req) => {
    const s = req.editSession!;
    return {
      status: 'active',
      expiresAt: s.expiresAt,
      expiresInSec: s.expiresInSec,
      activeVersion: s.activeVersion,
      rekeyRequired: s.rekeyRequired,
    };
  });

  app.get('/edit-sessions/current/keys', sessionOpts, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { projectId } = req.editSession!;
    const record = sessionAudit(req, 'key.fetch');
    let dek: ProjectKey | undefined = await keyService.getActiveProjectKey(projectId);
    let nameKey: Buffer | undefined;
    try {
      nameKey = await keyService.getNameKey(projectId);
      const status = await releaseKeys(req, [dek.key, nameKey]);
      // A rotation that committed after the key read would leave the client on a readonly DEK.
      // Fetch the version the check saw, not the active one: a removal after the check rotates again.
      if (status.activeVersion !== dek.version) {
        zeroize(dek.key);
        dek = undefined;
        const version = status.activeVersion;
        dek = await keyService.getProjectKey(projectId, version).catch(async (err: unknown) => {
          if (err instanceof KeyDestroyedError) await record('denied', { version, reason: 'destroyed', via: 'edit_session' });
          throw err;
        });
      }
      await record('ok', { version: dek.version, nameKey: true, via: 'edit_session' });
      return { dek: { version: dek.version, key: b64(dek.key) }, nameKey: b64(nameKey) };
    } finally {
      if (dek) zeroize(dek.key);
      if (nameKey) zeroize(nameKey);
    }
  });

  app.get('/edit-sessions/current/keys/:version', sessionOpts, async (req, reply) => {
    void reply.header('cache-control', 'no-store');
    const { version } = versionParams.parse(req.params);
    const record = sessionAudit(req, 'key.fetch');
    let key: ProjectKey;
    try {
      key = await keyService.getProjectKey(req.editSession!.projectId, version);
    } catch (err) {
      if (err instanceof KeyDestroyedError) await record('denied', { version, reason: 'destroyed', via: 'edit_session' });
      if (err instanceof KeyNotFoundError) await record('denied', { version, reason: 'not_found', via: 'edit_session' });
      throw err;
    }
    try {
      await releaseKeys(req, [key.key]);
      await record('ok', { version: key.version, nameKey: false, via: 'edit_session' });
      return { version: key.version, key: b64(key.key), status: key.status };
    } finally {
      zeroize(key.key);
    }
  });

  app.post('/edit-sessions/current/rekey-lease', sessionOpts, async (req) => {
    const { id, userId, projectId } = req.editSession!;
    const { expiresAt, expiresInSec, activeVersion } = await projectService.acquireRekeyLease(projectId, id, {
      userId,
      ...requestMeta(req),
    });
    return { expiresAt, expiresInSec, activeVersion };
  });

  app.delete('/edit-sessions/current/rekey-lease', sessionOpts, async (req, reply) => {
    const { id, userId, projectId } = req.editSession!;
    await projectService.releaseRekeyLease(projectId, id, { userId, ...requestMeta(req) });
    return reply.code(204).send();
  });

  app.post('/edit-sessions/current/rekey-complete', sessionOpts, async (req, reply) => {
    const { version } = rekeyCompleteBody.parse(req.body);
    const { id, userId, projectId } = req.editSession!;
    await projectService.completeRekey(projectId, version, { userId, ...requestMeta(req) }, { editSessionId: id });
    return reply.code(204).send();
  });

  app.delete('/edit-sessions/current', sessionOpts, async (req, reply) => {
    const s = req.editSession!;
    await editSessionService.end(s.id);
    await sessionAudit(req, 'edit_session.end')('ok', { editSessionId: s.id });
    return reply.code(204).send();
  });
}
