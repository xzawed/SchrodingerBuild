import { createHash } from 'node:crypto';

// The build and run environment images of a target (M3-A design 5.10). The CLI and the editor (M13 design 5.4) build
// the same Dockerfile under the same tag with the same arguments, so either one reuses what the other built.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What envImageTag makes. */
export const ENV_IMAGE_TAG = /^sbuild-env-[0-9a-f]{8}:[0-9a-f]{12}$/;

/**
 * sbuild-env-<project 8>:<sha256(Dockerfile) 12>: the same Dockerfile of one project builds once. The hash is over the
 * decoded text (UTF-8, a BOM and CRLF kept), which is what both callers hold.
 */
export function envImageTag(projectId: string, dockerfile: string): string {
  return `sbuild-env-${projectId.slice(0, 8)}:${createHash('sha256').update(dockerfile).digest('hex').slice(0, 12)}`;
}

/** `docker build -`: the Dockerfile on stdin and no context, so COPY and ADD of local files fail. */
export function envImageBuildArgs(tag: string, projectId: string): string[] {
  if (typeof tag !== 'string' || !ENV_IMAGE_TAG.test(tag)) throw new TypeError('invalid image');
  if (typeof projectId !== 'string' || !UUID.test(projectId)) throw new TypeError('invalid project');
  return ['build', '-t', tag, '--label', 'io.sbuild=1', '--label', `io.sbuild.project=${projectId}`, '-'];
}
