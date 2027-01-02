// The user settings `m3b.mjs prepare` writes into an isolated profile. It runs no CLI, so the tests import it.

/**
 * Only what a measurement needs: every other setting keeps the editor's default. VS Code 1.148 opens an experimental
 * onboarding modal ("Sign in to use GitHub Copilot") in a new profile. With it the first container window did not
 * resolve in 9 minutes; with it off the same queue went on (2026-11-29).
 *
 * `workspaceTrust`: `security.workspace.trust.enabled`. It is an application setting, so only the user settings count,
 * and its default differs: on in VS Code, off in Cursor. Without it nothing is written.
 *
 * @param {{ proxy?: string, localPortHost?: string, workspaceTrust?: string }} options
 */
export function profileSettings({ proxy, localPortHost, workspaceTrust }) {
  if (workspaceTrust !== undefined && workspaceTrust !== 'on' && workspaceTrust !== 'off') throw new Error('--workspace-trust on|off');
  return {
    'update.mode': 'none',
    'workbench.welcomePage.experimentalOnboarding': false,
    ...(proxy === undefined ? {} : { 'sbuild.containerProxy': proxy }),
    ...(localPortHost === undefined ? {} : { 'remote.localPortHost': localPortHost }),
    ...(workspaceTrust === undefined ? {} : { 'security.workspace.trust.enabled': workspaceTrust === 'on' }),
  };
}
