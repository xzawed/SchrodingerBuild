// The `targets` section of schrodinger.yml, its rules and globs, and the environment image tags: shared by the CLI
// and the host extension (M13 design 5.1). The helper and anything bundled into the container take only
// `@sbuild/targets/rules` and `@sbuild/targets/glob`: this entry point brings in the YAML parser.
export * from './config-error.js';
export * from './env-image.js';
export * from './glob.js';
export * from './rules.js';
export { parseTarget, parseTargets, selectTarget, targetFilePath, TargetSelectError } from './targets.js';
export type { BuildSection, RunSection, Target, TestSection } from './targets.js';
