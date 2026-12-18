// The queue template renderer of the M3-B driver (m3b.mjs). It runs no CLI, so the tests import it (M5-B3 Task 4).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A value as the text inside a JSON string. */
export const jsonText = (value) => JSON.stringify(value).slice(1, -1);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The version sbuild-ui pins for a bundled file (`pinned-resources.json`), for the B10 checks: `<major>.<minor>.<patch>`
 * with an optional `-<letters and digits>` (the C# fork's `11.10.5-ga83ff0cc93`). Nothing else, so the value is plain
 * text inside the check scripts' quoted patterns. Throws naming the file otherwise.
 *
 * @param {Record<string, { version?: unknown }>} pins
 * @param {string} name
 */
export function pinnedVersion(pins, name) {
  const version = pins[name]?.version;
  if (typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+)?$/.test(version)) {
    throw new Error(`no pinned version for ${name}`);
  }
  return version;
}

/**
 * Queue templates are JSON with no machine paths. Inside strings: `{{clone}}`, `{{repo}}`, `{{work}}`, `{{projectId}}`,
 * `{{appData}}`, `{{localAppData}}`, `{{temp}}`, `{{editorKind}}`, `{{scanImage}}`, `{{markerGit}}`, `{{markerTask}}`,
 * `{{rustAnalyzerPin}}`, `{{csharpPin}}`, `{{startMs}}`, `{{fixture:<name>}}` (a folder under the fixtures) and
 * `{{devCacheVolume:<cache>}}` (the volume sbuild-ui mounts for that cache of the project:
 * `sbuild-devcache-<first 8 of the project ID>-<cache>`). A whole string
 * `"{{num:<name>}}"` becomes that number, and `"{{file:<name>}}"` becomes the text of that file of `ctx.templates` (a
 * script for `containerCheck`). M4: `{{m4Fixture}}` (the M4 example folder) and `{{m4Seed}}` (the seed `bare` made; a
 * template that uses it needs one). M9: `{{m9Fixture}}` (the M9 example folder). M10: `{{m10Fixture}}`. M13: `{{m13Fixture}}`
 * (the target example of scripts/e2e/m13.mjs). Throws on anything else.
 *
 * @param {string} text
 * @param {Record<string, string | number>} vars
 * @param {{ templates: string; fixtures: string; cacheNames: readonly string[] }} ctx
 */
export function render(text, vars, ctx) {
  // Every placeholder must be one of the forms below; one the replacements skip would reach the harness as text.
  for (const [whole] of text.matchAll(/\{\{[^{}]*\}\}/g)) {
    if (!/^\{\{(?:file:[a-z0-9.-]+|num:[A-Za-z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*(?::[a-z][a-z0-9-]*)?)\}\}$/.test(whole)) {
      throw new Error(`unknown placeholder ${whole}`);
    }
  }
  return text
    .replace(/"\{\{file:([a-z0-9.-]+)\}\}"/g, (_, f) => JSON.stringify(readFileSync(join(ctx.templates, f), 'utf8')))
    .replace(/"\{\{num:([A-Za-z][A-Za-z0-9]*)\}\}"/g, (whole, key) => {
      if (typeof vars[key] !== 'number') throw new Error(`not a number: ${whole}`);
      return String(vars[key]);
    })
    .replace(/\{\{([A-Za-z][A-Za-z0-9]*)(?::([a-z][a-z0-9-]*))?\}\}/g, (whole, key, arg) => {
      if (key === 'fixture' && arg !== undefined) return jsonText(join(ctx.fixtures, arg));
      if (key === 'devCacheVolume' && arg !== undefined) {
        if (!ctx.cacheNames.includes(arg)) throw new Error(`unknown placeholder ${whole}: languages.json lists no such cache`);
        const projectId = vars.projectId;
        if (typeof projectId !== 'string' || !UUID.test(projectId)) throw new Error(`${whole} needs a project ID; run node scripts/e2e/onprem.mjs up first`);
        return jsonText(`sbuild-devcache-${projectId.slice(0, 8)}-${arg}`);
      }
      if (arg !== undefined || !(key in vars)) throw new Error(`unknown placeholder ${whole}`);
      return typeof vars[key] === 'number' ? String(vars[key]) : jsonText(vars[key]);
    });
}
