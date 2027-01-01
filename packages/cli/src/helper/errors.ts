/**
 * Why the helper stopped. The CLI shows the code; nothing else leaves the helper, because a message
 * or a path could carry a plaintext name.
 */
export type HelperErrorCode =
  /** The key frame is malformed, truncated, too long or breaks a field rule. */
  | 'BAD_FRAME'
  /** An unknown command, or one that does not fit the mode or the phase. */
  | 'BAD_COMMAND'
  /** No frame, or no ping, within the deadline. */
  | 'PING_TIMEOUT'
  /** `abort`, or stdin ended. */
  | 'ABORTED'
  /** The folder the plaintext would be written to is not on tmpfs; nothing was written. */
  | 'NOT_TMPFS'
  /** Files of the clone did not decrypt; `failed` counts them. */
  | 'DECRYPT_FAILED'
  /** An entry of the clone vanished or changed kind while the tree was read. */
  | 'SOURCE_CHANGED'
  /** The build volume ran out of space or inodes: the source is bigger than the target's build.memory. */
  | 'NO_SPACE'
  /** An artifact or report pattern matched nothing, or the build never made its folder; `pattern` is its index. */
  | 'NO_MATCH'
  /** A matched artifact is a symlink or a special file, or the folder the patterns start in is reached through a link. */
  | 'NOT_REGULAR'
  /** A matched artifact's path is not in normal form (NFC), so it cannot be sealed as is. */
  | 'BAD_NAME'
  /** An artifact's size changed while it was sealed. */
  | 'ARTIFACT_CHANGED'
  /** More artifacts than MAX_FILES. */
  | 'TOO_MANY_FILES'
  /** The list of the artifacts, with the run section, over MAX_MANIFEST_BYTES. */
  | 'LIST_TOO_BIG'
  /** The artifacts break another list rule. */
  | 'MANIFEST_INVALID'
  /** The bundle, or a report, could not be written to the output folder. */
  | 'WRITE_FAILED'
  /** A report has the path of a decrypted source file (M12). */
  | 'FROM_SOURCE'
  /** A report has more than one hard link (M12). */
  | 'LINKED'
  /** A report's bytes equal a decrypted source file's (M12). */
  | 'SOURCE_COPY'
  /** More reports than REPORT_LIMITS.files (M12). */
  | 'TOO_MANY'
  /** A report, or all of them, over REPORT_LIMITS (M12). */
  | 'TOO_BIG'
  /** Not a sealed bundle, or not a regular file. */
  | 'BAD_BUNDLE'
  /** The bundle belongs to another project. */
  | 'WRONG_PROJECT'
  /** No artifact key for the bundle's key version. */
  | 'UNKNOWN_KEY'
  /** The bundle failed authentication. */
  | 'TAMPERED'
  /** An authenticated payload that breaks the list rules. */
  | 'BAD_PAYLOAD'
  /** Writing the unsealed files failed. */
  | 'UNSEAL_FAILED'
  | 'INTERNAL';

/** Counts only: an index or a number of files. */
export interface HelperErrorDetail {
  pattern?: number;
  failed?: number;
}

export class HelperError extends Error {
  constructor(
    readonly code: HelperErrorCode,
    readonly detail: HelperErrorDetail = {},
  ) {
    super(code);
    this.name = 'HelperError';
  }
}
