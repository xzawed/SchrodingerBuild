/**
 * A `schrodinger.yml` problem the CLI found. The message names the key path, never a value:
 * the file is part of the protected source.
 */
export class TargetsConfigError extends Error {
  constructor(
    readonly item: string,
    readonly problem: 'invalid' | 'missing' | 'unknown key' = 'invalid',
  ) {
    super(`schrodinger.yml: ${problem} ${item}`);
    this.name = 'TargetsConfigError';
  }
}
