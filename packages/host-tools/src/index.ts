// What the CLI and the host extension share about programs on the user's PC. It takes nothing from the other packages
// or an editor API, and never goes into a container: not the workspace extension's bundle, not the CLI helper's.
export * from './git-filters.js';
export * from './process-tree.js';
export * from './program.js';
