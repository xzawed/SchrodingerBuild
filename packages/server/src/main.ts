import { loadConfig } from './config.js';
import { createDeps } from './deps.js';
import { buildApp } from './http/app.js';
import { EnvKeyProvider } from './keys/key-provider.js';
import { startCleanup, startLockSweeper, startScheduler } from './scheduler.js';
import { logStartupWarnings } from './startup-warnings.js';

// Never print an error object or stack: pg errors reference the client config, including DATABASE_URL.
const errorSummary = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // Mail lines go to the console until the app logger exists.
  let mailLog = (line: string): void => console.log(line);
  const deps = await createDeps(config, EnvKeyProvider.fromEnv(process.env), { log: (line) => mailLog(line) });
  const app = await buildApp(deps);
  mailLog = (line) => app.log.info(line);
  let stopScheduler = (): void => {};
  let stopLockSweeper = (): void => {};
  let stopCleanup = async (): Promise<void> => {};

  let shutdown: Promise<void> | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    shutdown ??= (async () => {
      app.log.info(`${signal} received, shutting down`);
      stopScheduler();
      stopLockSweeper();
      const cleanupEnded = stopCleanup();
      await app.close();
      await deps.mail.idle();
      await cleanupEnded;
      await deps.pool.end();
    })().catch((err: unknown) => {
      console.error(`shutdown failed: ${errorSummary(err)}`);
      process.exit(1);
    });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  await app.listen({ host: config.host, port: config.port });
  if (shutdown) return;
  const schedulerLog = (msg: string, err?: unknown): void =>
    err === undefined ? app.log.info(msg) : app.log.error(`${msg}: ${errorSummary(err)}`);
  stopScheduler = startScheduler(deps.keyService, { rotationDays: config.masterKeyRotationDays, log: schedulerLog });
  stopLockSweeper = startLockSweeper(deps.lockout, { log: schedulerLog });
  stopCleanup = startCleanup(deps.cleanup, { log: schedulerLog });
  // Not awaited: it asks the mail server, which can take as long as a mail.
  void logStartupWarnings(config, (line) => app.log.warn(line));
}

main().catch((err: unknown) => {
  console.error(`startup failed: ${errorSummary(err)}`);
  process.exit(1);
});
