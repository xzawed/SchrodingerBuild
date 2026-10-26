import { hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { KEY_LENGTH } from '@sbuild/crypto';

export interface RootKey {
  id: string;
  key: Buffer;
}

export interface KeyProvider {
  current(): RootKey;
  byId(id: string): RootKey | undefined;
}

const MAX_ID_BYTES = 255;

function assertRootKey(name: string, root: RootKey): void {
  const idBytes = Buffer.byteLength(root.id, 'utf8');
  if (idBytes < 1 || idBytes > MAX_ID_BYTES) {
    throw new Error(`${name} id must be 1-${MAX_ID_BYTES} bytes`);
  }
  if (root.key.length !== KEY_LENGTH) {
    throw new Error(`${name} must be ${KEY_LENGTH} bytes`);
  }
}

function decodeKey(name: string, encoded: string): Buffer {
  const text = encoded.trim();
  const key = Buffer.from(text, 'base64');
  if (key.length !== KEY_LENGTH || key.toString('base64') !== text) {
    throw new Error(`${name} must be base64 of ${KEY_LENGTH} bytes`);
  }
  return key;
}

export class EnvKeyProvider implements KeyProvider {
  readonly #current: RootKey;
  readonly #previous: RootKey | undefined;

  constructor(current: RootKey, previous?: RootKey) {
    assertRootKey('root key', current);
    if (previous) {
      assertRootKey('previous root key', previous);
      if (previous.id === current.id) {
        throw new Error('previous root key id must differ from the current root key id');
      }
    }
    this.#current = current;
    this.#previous = previous;
  }

  static fromEnv(env: NodeJS.ProcessEnv): EnvKeyProvider {
    const id = env.ROOT_KEY_ID;
    if (!id) throw new Error('ROOT_KEY_ID is required');
    if (Buffer.byteLength(id, 'utf8') > MAX_ID_BYTES) {
      throw new Error(`ROOT_KEY_ID must be 1-${MAX_ID_BYTES} bytes`);
    }

    const inline = env.ROOT_KEY;
    const file = env.ROOT_KEY_FILE;
    if (Boolean(inline) === Boolean(file)) {
      throw new Error('set exactly one of ROOT_KEY or ROOT_KEY_FILE');
    }
    const key = inline
      ? decodeKey('ROOT_KEY', inline)
      : decodeKey('ROOT_KEY_FILE', readFileSync(file!, 'utf8'));

    const previousId = env.ROOT_KEY_PREVIOUS_ID;
    const previousKey = env.ROOT_KEY_PREVIOUS;
    if (Boolean(previousId) !== Boolean(previousKey)) {
      throw new Error('ROOT_KEY_PREVIOUS_ID and ROOT_KEY_PREVIOUS must be set together');
    }
    const previous =
      previousId && previousKey ? { id: previousId, key: decodeKey('ROOT_KEY_PREVIOUS', previousKey) } : undefined;

    return new EnvKeyProvider({ id, key }, previous);
  }

  current(): RootKey {
    return this.#current;
  }

  byId(id: string): RootKey | undefined {
    if (id === this.#current.id) return this.#current;
    if (id === this.#previous?.id) return this.#previous;
    return undefined;
  }
}

export function deriveSubkey(root: RootKey, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', root.key, Buffer.alloc(0), Buffer.from(purpose, 'utf8'), KEY_LENGTH));
}
