// The language list the scripts read (M5-A design 6.2). The source is packages/ext-protocol/src/languages.json,
// which the extensions read too; adding a language there adds it to the image build, packaging and checks.
import { readFileSync } from 'node:fs';

/** The entries of languages.json, as written. */
export const LANGUAGES = JSON.parse(readFileSync(new URL('../../packages/ext-protocol/src/languages.json', import.meta.url), 'utf8'));
/** Language ids, in the list's order. */
export const LANGS = LANGUAGES.map((entry) => entry.id);
/**
 * Folders under images/ the extension ships: the shared files, one dev image per language, then the overlay that makes a
 * target's build environment an editor container (M13 design 5.5).
 */
export const IMAGE_DIRS = ['common', ...LANGS.map((id) => `dev-${id}`), 'dev-target'];
