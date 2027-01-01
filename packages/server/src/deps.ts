import type pg from 'pg';
import { AuditService } from './audit/audit-service.js';
import { AuthService } from './auth/auth-service.js';
import { LockoutService } from './auth/lockout.js';
import { TokenService } from './auth/token-service.js';
import { BuildTokenService } from './build-tokens/build-token-service.js';
import { CleanupService } from './cleanup/cleanup-service.js';
import type { Config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool, type DatabaseLimits } from './db/pool.js';
import { DeployCredentialService } from './deploy-credentials/deploy-credential-service.js';
import { EditSessionService } from './edit-sessions/edit-session-service.js';
import type { KeyProvider } from './keys/key-provider.js';
import { KeyService } from './keys/key-service.js';
import { LinkService } from './links/link-service.js';
import { RecoveryService } from './links/recovery-service.js';
import { MailDispatcher } from './mail/dispatcher.js';
import { createNotifier, type Notifier } from './mail/notifier.js';
import { ProjectService } from './projects/project-service.js';
import { UserService } from './users/user-service.js';

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  keyService: KeyService;
  authService: AuthService;
  userService: UserService;
  links: LinkService;
  lockout: LockoutService;
  recovery: RecoveryService;
  projectService: ProjectService;
  buildTokenService: BuildTokenService;
  editSessionService: EditSessionService;
  deployCredentials: DeployCredentialService;
  audit: AuditService;
  mail: MailDispatcher;
  cleanup: CleanupService;
}

export interface CreateDepsOptions {
  /** Overrides the transport chosen by MAIL_TRANSPORT (tests use MemoryNotifier). */
  notifier?: Notifier;
  /** Receives mail transport output and mail failures. */
  log?: (line: string) => void;
  /** Replaces the time limits of the database connections (tests). */
  databaseLimits?: DatabaseLimits;
}

export async function createDeps(config: Config, keys: KeyProvider, opts: CreateDepsOptions = {}): Promise<AppDeps> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const pool = createPool(config.databaseUrl, opts.databaseLimits);
  try {
    // A migration may take longer than a request, so it gets connections of its own without that limit.
    const unlimited = createPool(config.databaseUrl, { ...opts.databaseLimits, queryMs: 0 });
    try {
      await migrate(unlimited);
    } finally {
      await unlimited.end();
    }
    const audit = new AuditService(pool);
    const keyService = new KeyService(pool, keys, audit);
    await keyService.verifyOrInit();
    await keyService.ensureNameKeys();
    const userService = new UserService(pool, keyService, audit);
    const links = new LinkService(pool, keyService, audit, config);
    // Otherwise a missing or wrong previous root key only surfaces as failed logins and re-enrolments. In one
    // call, because an OTP secret and a pending one under the same root key prove it for each other.
    keyService.assertSealedSecretsOpen([...(await userService.sealedSecrets()), ...(await links.sealedSecrets())]);
    const tokens = new TokenService(keys, config.accessTokenTtlSec);
    const mail = new MailDispatcher(opts.notifier ?? createNotifier(config, log), audit, log);
    const lockout = new LockoutService(pool, links, mail, audit, config);
    return {
      config,
      pool,
      keyService,
      authService: new AuthService(pool, keyService, tokens, audit, lockout, config),
      userService,
      links,
      lockout,
      recovery: new RecoveryService(pool, links, lockout, keyService, mail, audit),
      projectService: new ProjectService(pool, keyService, audit, config),
      buildTokenService: new BuildTokenService(pool, config.buildTokenTtlSec),
      editSessionService: new EditSessionService(pool, config),
      deployCredentials: new DeployCredentialService(pool, audit),
      audit,
      mail,
      cleanup: new CleanupService(pool, config),
    };
  } catch (err) {
    await pool.end();
    throw err;
  }
}
