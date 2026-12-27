import { isDeepStrictEqual } from 'node:util';
import { LANGS } from './languages.mjs';

export const BUNDLE_INPUTS = /^packages\/(ext-workspace\/(src\/|esbuild\.mjs$)|(sync|crypto|ext-protocol)\/(src\/|package\.json$))/;

export const WORKSPACE_MANIFEST = 'packages/ext-workspace/package.json';

/** Manifest keys the installed extension does not depend on. */
const NOT_INSTALLED = ['version', 'scripts', 'devDependencies'];

/**
 * What the images tagged `sbuild-dev-<lang>:<sbuild-ui version>` are built from: an existing tag is not built again
 * (`imageTag` in container.ts, local-window.ts). Not `dev-target`: the overlay's tag carries a hash of its recipe
 * (`OVERLAY_RECIPE` in target-image.ts). The files directly under images/ are never sent to an image.
 */
export const IMAGE_INPUTS = new RegExp(`^images/(common|${LANGS.map((id) => `dev-${id}`).join('|')})/`);

const SEMVER = /^\d+\.\d+\.\d+$/;

/**
 * @param {string} version
 * @returns {number[]}
 */
function versionParts(version) {
  return version.split('.').map((part) => Number(part));
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {-1 | 0 | 1} negative when left is older than right
 */
function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

/**
 * @param {string} label
 * @param {unknown} version
 * @returns {string | null}
 */
function malformedPart(label, version) {
  if (typeof version === 'string' && SEMVER.test(version)) return null;
  const shown = typeof version === 'string' ? version : String(version);
  return `${label} '${shown}'`;
}

/**
 * @param {{ extension: string, inputs: string }} names for the reasons
 * @param {string[]} inputs changed paths that need a higher version
 * @param {string} baseVersion
 * @param {string} headVersion
 * @returns {{ ok: boolean, inputs: string[], reason?: string }}
 */
function bumpVerdict(names, inputs, baseVersion, headVersion) {
  const problems = [malformedPart('base', baseVersion), malformedPart('head', headVersion)].filter(
    (part) => part !== null,
  );
  if (problems.length > 0) {
    return {
      ok: false,
      inputs,
      reason: `malformed ${names.extension} version: ${problems.join(', ')}`,
    };
  }
  if (compareVersions(headVersion, baseVersion) < 0) {
    return {
      ok: false,
      inputs,
      reason: `${names.extension} version was lowered: ${baseVersion} -> ${headVersion}`,
    };
  }
  if (inputs.length > 0 && compareVersions(headVersion, baseVersion) === 0) {
    const shown = baseVersion === headVersion ? baseVersion : `${baseVersion} -> ${headVersion}`;
    return {
      ok: false,
      inputs,
      reason: `${names.inputs} changed but the ${names.extension} version is unchanged (${shown})`,
    };
  }
  return { ok: true, inputs };
}

/**
 * @param {Record<string, unknown>} manifest
 * @returns {Record<string, unknown>}
 */
function installedPart(manifest) {
  return Object.fromEntries(Object.entries(manifest).filter(([key]) => !NOT_INSTALLED.includes(key)));
}

/**
 * @param {string[]} changed
 * @param {Record<string, any>} baseManifest packages/ext-workspace/package.json at the base
 * @param {Record<string, any>} headManifest the same file now
 * @returns {{ ok: boolean, inputs: string[], reason?: string }} inputs = changed paths matching BUNDLE_INPUTS, and the
 * manifest when what the installed extension reads from it differs
 */
export function wsBumpVerdict(changed, baseManifest, headManifest) {
  const manifestDiffers = !isDeepStrictEqual(installedPart(baseManifest), installedPart(headManifest));
  const inputs = changed.filter((path) => BUNDLE_INPUTS.test(path) || (path === WORKSPACE_MANIFEST && manifestDiffers));
  return bumpVerdict({ extension: 'workspace extension', inputs: 'bundle inputs' }, inputs, baseManifest.version, headManifest.version);
}

/**
 * @param {string[]} changed
 * @param {string} baseVersion the sbuild-ui version at the base
 * @param {string} headVersion
 * @returns {{ ok: boolean, inputs: string[], reason?: string }} inputs = changed paths matching IMAGE_INPUTS
 */
export function imageBumpVerdict(changed, baseVersion, headVersion) {
  const inputs = changed.filter((path) => IMAGE_INPUTS.test(path));
  return bumpVerdict({ extension: 'UI extension', inputs: 'dev image files' }, inputs, baseVersion, headVersion);
}
