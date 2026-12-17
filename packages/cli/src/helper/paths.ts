/** Where the helper container sees each mount (design 5.5, 5.8). The CLI's docker arguments use the same. */
export const HELPER_PATHS = {
  /** The clone, read-only. */
  cipher: '/cipher',
  /** The tmpfs build volume; the source is decrypted to `work/src`. */
  work: '/work',
  /** The output folder the bundle is written to. */
  sealed: '/sealed',
  /** The folder holding the bundle to unseal, read-only. */
  bundleDir: '/bundle',
  /** The tmpfs app volume. */
  app: '/app',
  /** `sbuild test`: the output folder the reports folder is written to (M12 design 5.3 step 6). */
  reports: '/reports',
} as const;
