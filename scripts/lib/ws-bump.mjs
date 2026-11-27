export const BUNDLE_INPUTS = /^packages\/(ext-workspace\/(src\/|esbuild\.mjs$)|(sync|crypto|ext-protocol)\/(src\/|package\.json$))/;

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
 * @param {string[]} changed
 * @param {string} baseVersion
 * @param {string} headVersion
 * @returns {{ ok: boolean, inputs: string[], reason?: string }} inputs = changed paths matching BUNDLE_INPUTS
 */
export function wsBumpVerdict(changed, baseVersion, headVersion) {
  const inputs = changed.filter((path) => BUNDLE_INPUTS.test(path));
  const problems = [malformedPart('base', baseVersion), malformedPart('head', headVersion)].filter(
    (part) => part !== null,
  );
  if (problems.length > 0) {
    return {
      ok: false,
      inputs,
      reason: `malformed workspace extension version: ${problems.join(', ')}`,
    };
  }
  if (compareVersions(headVersion, baseVersion) < 0) {
    return {
      ok: false,
      inputs,
      reason: `workspace extension version was lowered: ${baseVersion} -> ${headVersion}`,
    };
  }
  if (inputs.length > 0 && compareVersions(headVersion, baseVersion) === 0) {
    const shown = baseVersion === headVersion ? baseVersion : `${baseVersion} -> ${headVersion}`;
    return {
      ok: false,
      inputs,
      reason: `bundle inputs changed but the version is unchanged (${shown})`,
    };
  }
  return { ok: true, inputs };
}
