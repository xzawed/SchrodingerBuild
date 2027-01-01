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
      // A rotation that forgot to replace the key: it would run to its end and leave the old key in use.
      if (previous.key.equals(current.key)) {
        throw new Error(
          'ROOT_KEY (or ROOT_KEY_FILE) and ROOT_KEY_PREVIOUS (or ROOT_KEY_PREVIOUS_FILE) hold the same key; ' +
            'the first must be the new one',
        );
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
    const previousInline = env.ROOT_KEY_PREVIOUS;
    const previousFile = env.ROOT_KEY_PREVIOUS_FILE;
    if (previousInline && previousFile) {
      throw new Error('set only one of ROOT_KEY_PREVIOUS or ROOT_KEY_PREVIOUS_FILE');
    }
    if (Boolean(previousId) !== Boolean(previousInline || previousFile)) {
      throw new Error('ROOT_KEY_PREVIOUS_ID and ROOT_KEY_PREVIOUS (or ROOT_KEY_PREVIOUS_FILE) must be set together');
    }
    if (!previousId) return new EnvKeyProvider({ id, key });
    const previousKey = previousInline
      ? decodeKey('ROOT_KEY_PREVIOUS', previousInline)
      : decodeKey('ROOT_KEY_PREVIOUS_FILE', readFileSync(previousFile!, 'utf8'));

    return new EnvKeyProvider({ id, key }, { id: previousId, key: previousKey });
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
