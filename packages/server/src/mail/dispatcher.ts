import type { AuditService } from '../audit/audit-service.js';
import type { MailMessage, Notifier } from './notifier.js';

export type MailPurpose = 'unlock' | 'invite_code' | 'credential_changed';

const errorSummary = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error');

// SMTP error messages echo the server's reply, which usually quotes the recipient address: log codes only.
export function sendErrorSummary(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const { code, responseCode } = err as { code?: unknown; responseCode?: unknown };
  return [
    err.name,
    typeof code === 'string' ? `code=${code}` : undefined,
    typeof responseCode === 'number' ? `responseCode=${responseCode}` : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(' ');
}

export class MailDispatcher {
  readonly #notifier: Notifier;
  readonly #audit: AuditService;
  readonly #log: (line: string) => void;
  readonly #pending = new Set<Promise<void>>();

  constructor(notifier: Notifier, audit: AuditService, log: (line: string) => void) {
    this.#notifier = notifier;
    this.#audit = audit;
    this.#log = log;
  }

  /** Sends in the background; call only after the transaction that produced the mail has committed. */
  dispatch(msg: MailMessage, meta: { purpose: MailPurpose; userId: string }): void {
    const sending: Promise<void> = this.#deliver(msg, meta).finally(() => this.#pending.delete(sending));
    this.#pending.add(sending);
  }

  async idle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all(this.#pending);
  }

  async #deliver(msg: MailMessage, meta: { purpose: MailPurpose; userId: string }): Promise<void> {
    let result: 'ok' | 'error' = 'ok';
    try {
      await this.#notifier.send(msg);
    } catch (err) {
      result = 'error';
      this.#safeLog(`mail.send failed: purpose=${meta.purpose} userId=${meta.userId} ${sendErrorSummary(err)}`);
    }
    try {
      await this.#audit.record({
        action: 'mail.send',
        result,
        detail: { purpose: meta.purpose, targetUserId: meta.userId },
      });
    } catch (err) {
      this.#safeLog(`mail.send audit failed: ${errorSummary(err)}`);
    }
  }

  // #deliver runs unawaited: a throwing logger must not become an unhandled rejection or reject idle().
  #safeLog(line: string): void {
    try {
      this.#log(line);
    } catch {
      // Nowhere left to report it.
    }
  }
}
