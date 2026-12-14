// Types for seccomp.mjs, so TypeScript tests (ext-ui, cli) can import the generator.
export declare const RLIMIT_CORE: 4;
export declare const SECCOMP_FILE: 'seccomp.json';
export declare const UPSTREAM: { tag: string; path: string; module: string; sha256: string };
export declare function coreLockedProfile(upstream: unknown): unknown;
export declare function sbuildSeccompJson(): string;
