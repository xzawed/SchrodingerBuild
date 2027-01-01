import { NameCipher, zeroize } from '@sbuild/crypto';

export function isZeroKey(key: Buffer): boolean {
  return key.every((byte) => byte === 0);
}

/** Owns every key buffer handed to it: `dispose()` zeroes them all. */
export class KeyRing {
  readonly nameKey: Buffer;
  /** The name rules with `nameKey`, derived once. It would work on with a zeroed `nameKey`: check that one first. */
  readonly names: NameCipher;
  private readonly keys = new Map<number, Buffer>();
  private activeVersion: number;
  private disposed = false;

  constructor(nameKey: Buffer, active: { version: number; key: Buffer }) {
    this.nameKey = nameKey;
    this.names = new NameCipher(nameKey);
    this.keys.set(active.version, active.key);
    this.activeVersion = active.version;
  }

  get active(): { version: number; key: Buffer } {
    return { version: this.activeVersion, key: this.keys.get(this.activeVersion)! };
  }

  get(version: number): Buffer | undefined {
    return this.keys.get(version);
  }

  add(version: number, key: Buffer): void {
    const existing = this.keys.get(version);
    if (this.disposed || (existing !== undefined && existing !== key)) {
      zeroize(key);
      return;
    }
    this.keys.set(version, key);
  }

  setActive(version: number): void {
    if (!this.keys.has(version)) {
      throw new Error(`key version ${version} is not in the ring`);
    }
    this.activeVersion = version;
  }

  dispose(): void {
    this.disposed = true;
    for (const key of this.keys.values()) zeroize(key);
    zeroize(this.nameKey);
    this.names.dispose();
  }
}
