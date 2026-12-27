import type * as vscode from 'vscode';
import { expect, test } from 'vitest';
import { TokenStore, serverOrigin } from '../src/secrets.js';
import { editSessionSecretKey } from '../src/state-keys.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const KEY = editSessionSecretKey(PROJECT, CLONE);
const SERVER = 'https://sbuild.example';

function store(values: Record<string, string> = {}) {
  const map = new Map(Object.entries(values));
  const secrets = {
    get: async (key: string) => map.get(key),
    store: async (key: string, value: string) => void map.set(key, value),
    delete: async (key: string) => void map.delete(key),
  } as unknown as vscode.SecretStorage;
  return { map, tokens: new TokenStore(secrets) };
}

test('a token is stored with the origin of its server and read back for that origin only', async () => {
  const { map, tokens } = store();
  await tokens.store(PROJECT, CLONE, `${SERVER}/base`, 'tok-1');

  expect(JSON.parse(map.get(KEY)!)).toEqual({ origin: SERVER, token: 'tok-1' });
  expect(await tokens.read(PROJECT, CLONE, SERVER)).toEqual({ token: 'tok-1' });
  expect(await tokens.get(PROJECT, CLONE, SERVER)).toBe('tok-1');

  for (const other of ['https://sbuild.example:8443', 'https://sbuild.example.org', 'http://127.0.0.1:8080', undefined]) {
    // Something is stored, but the token itself is not handed out.
    expect(await tokens.read(PROJECT, CLONE, other), String(other)).toEqual({});
    expect(await tokens.get(PROJECT, CLONE, other), String(other)).toBeUndefined();
  }
});

test('nothing stored reads as undefined', async () => {
  expect(await store().tokens.read(PROJECT, CLONE, SERVER)).toBeUndefined();
  expect(await store({ [KEY]: '' }).tokens.read(PROJECT, CLONE, SERVER)).toBeUndefined();
});

test('a value stored without its origin holds no token for any server', async () => {
  const bad = ['aB3_-token-of-an-older-version', '12345', 'null', '[]', '{}', `{"token":"t"}`, `{"origin":"${SERVER}"}`, `{"origin":"${SERVER}","token":""}`, `{"origin":"${SERVER}","token":7}`];
  for (const value of bad) {
    const { tokens } = store({ [KEY]: value });
    expect(await tokens.read(PROJECT, CLONE, SERVER), value).toEqual({});
    expect(await tokens.get(PROJECT, CLONE, SERVER), value).toBeUndefined();
  }
});

test('delete removes the value whatever its form', async () => {
  const { map, tokens } = store({ [KEY]: 'aB3_-token-of-an-older-version' });
  await tokens.delete(PROJECT, CLONE);
  expect(map.size).toBe(0);
});

test('serverOrigin leaves the path out and keeps a port that is not the default', () => {
  expect(serverOrigin('https://sbuild.example:443/base')).toBe('https://sbuild.example');
  expect(serverOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
});
