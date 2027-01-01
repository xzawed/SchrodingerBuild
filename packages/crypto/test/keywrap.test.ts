import { createCipheriv } from 'node:crypto';
import { expect, test } from 'vitest';
import { generateKey } from '../src/aead.js';
import { DecryptionError, type DecryptionErrorCode } from '../src/errors.js';
import { unwrapKey, wrapKey } from '../src/keywrap.js';

function expectCode(fn: () => unknown, code: DecryptionErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DecryptionError);
  expect((caught as DecryptionError).code).toBe(code);
}

test('wrapKey output is 60 bytes for 32-byte key and unwraps with same context', () => {
  const kek = generateKey();
  const key = generateKey();
  const w = wrapKey(kek, key, 'dek:p:1');
  expect(w).toHaveLength(60);
  expect(unwrapKey(kek, w, 'dek:p:1').equals(key)).toBe(true);
});

// Every wrapped key a server has stored is in this form: never regenerate it to make the test pass.
test('unwraps the golden wrapped key, and its bytes match an independent AES-256-GCM computation', () => {
  const golden = Buffer.from(
    '2ba8d053bc4f3bd3825d30defa9baef9aa5e2ee627ad4c1fcb81508aefdd62dc33bdd843490713256a634f1804d16f531972279aa388c17eac6a3ccb',
    'hex',
  );
  const kek = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
  const key = Buffer.from('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f', 'hex');
  const context = 'dek:0f6a1c2e-1111-4222-8333-444455556666:7';

  expect(unwrapKey(kek, golden, context).toString('hex')).toBe(key.toString('hex'));

  // nonce, ciphertext, tag; the context is the AAD.
  const nonce = golden.subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', kek, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(key), cipher.final()]);
  expect(golden.toString('hex')).toBe(Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('hex'));
});

test('unwrapKey rejects a different context, the wrong kek and changed bytes with code TAMPERED', () => {
  const kek = generateKey();
  const w = wrapKey(kek, generateKey(), 'dek:p:1');
  expectCode(() => unwrapKey(kek, w, 'dek:p:2'), 'TAMPERED');
  expectCode(() => unwrapKey(generateKey(), w, 'dek:p:1'), 'TAMPERED');
  // One byte of the nonce, of the ciphertext and of the tag.
  for (const at of [0, 12, w.length - 1]) {
    const changed = Buffer.from(w);
    changed[at] = changed[at]! ^ 1;
    expectCode(() => unwrapKey(kek, changed, 'dek:p:1'), 'TAMPERED');
  }
});

test('unwrapKey rejects truncated input with code MALFORMED', () => {
  const kek = generateKey();
  const w = wrapKey(kek, generateKey(), 'dek:p:1');
  for (const truncated of [Buffer.alloc(0), w.subarray(0, 12), w.subarray(0, 27)]) {
    expectCode(() => unwrapKey(kek, truncated, 'dek:p:1'), 'MALFORMED');
  }
});
