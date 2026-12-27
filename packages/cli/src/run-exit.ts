import { ApiError, deployCredentialEnd, InvalidServerUrlError, NetworkError } from '@sbuild/edit-client';
import { UsageError } from './args.js';
import { HelperError, type HelperErrorCode } from './helper/errors.js';
import { ImageError } from './images.js';
import { Cancelled, EXIT } from './job.js';
import { PromptCancelled } from './session.js';

// The exit codes of `sbuild run` with a deploy credential (M14 design 5.6). A service manager restarts on
// 1 and 4 and stays down on 0, 2, 3 and 130, so each code says whether starting again can help.

/** The server could not be reached, or could not answer now. */
export const RETRY = 4;

/** What is wrong with the bundle itself: the same file fails again. */
const BUNDLE_CODES: ReadonlySet<HelperErrorCode> = new Set(['BAD_BUNDLE', 'WRONG_PROJECT', 'UNKNOWN_KEY', 'TAMPERED', 'BAD_PAYLOAD']);

/** The code of a run that did not end with the app's own exit; for a stopped job, by why it stopped. */
export function credentialFailure(err: unknown): number {
  if (err instanceof Cancelled) {
    if (err.why === 'interrupt') return EXIT.INTERRUPTED;
    if (err.why === 'output') return EXIT.FAILED;
    return err.reason === 'unreachable' ? RETRY : EXIT.SESSION_ENDED;
  }
  if (err instanceof PromptCancelled) return EXIT.INTERRUPTED;
  if (err instanceof UsageError || err instanceof InvalidServerUrlError) return EXIT.USAGE;
  if (err instanceof NetworkError) return RETRY;
  if (err instanceof ApiError) {
    if (deployCredentialEnd(err.code) !== undefined) return EXIT.SESSION_ENDED;
    return err.status === 429 || err.status >= 500 ? RETRY : EXIT.FAILED;
  }
  if (err instanceof HelperError && BUNDLE_CODES.has(err.code)) return EXIT.USAGE;
  // The same image and the same mounts are refused again; a build or an inspect that failed may pass next time.
  if (err instanceof ImageError && err.code === 'ENV_VOLUME') return EXIT.USAGE;
  return EXIT.FAILED;
}

/** The app's own code would read as one of the CLI's: an app that exits 3 is not a revoked credential. */
export function credentialAppExit(code: number): number {
  return code === 0 ? EXIT.OK : EXIT.FAILED;
}
