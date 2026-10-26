import type pg from 'pg';
import { AuditService } from './audit/audit-service.js';
import { AuthService } from './auth/auth-service.js';
import { TokenService } from './auth/token-service.js';
import { BuildTokenService } from './build-tokens/build-token-service.js';
import type { Config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import type { KeyProvider } from './keys/key-provider.js';
import { KeyService } from './keys/key-service.js';
import { ProjectService } from './projects/project-service.js';
import { UserService } from './users/user-service.js';

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  keyService: KeyService;
  authService: AuthService;
  userService: UserService;
  projectService: ProjectService;
  buildTokenService: BuildTokenService;
  audit: AuditService;
}

export async function createDeps(config: Config, keys: KeyProvider): Promise<AppDeps> {
  const pool = createPool(config.databaseUrl);
  try {
    await migrate(pool);
    const audit = new AuditService(pool);
    const keyService = new KeyService(pool, keys, audit);
    await keyService.verifyOrInit();
    const userService = new UserService(pool, keyService, audit);
    await userService.verifySealedSecrets();
    const tokens = new TokenService(keys, config.accessTokenTtlSec);
    return {
      config,
      pool,
      keyService,
      authService: new AuthService(pool, keyService, tokens, audit, config),
      userService,
      projectService: new ProjectService(pool, keyService, audit),
      buildTokenService: new BuildTokenService(pool, config.buildTokenTtlSec),
      audit,
    };
  } catch (err) {
    await pool.end();
    throw err;
  }
}
