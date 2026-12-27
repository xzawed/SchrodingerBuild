import type * as vscode from 'vscode';
import { editSessionSecretKey } from './state-keys.js';

/** Scheme, host (in ASCII) and port of a server address; its path does not count. */
export function serverOrigin(server: string): string {
  return new URL(server).origin;
}

/** Undefined for a value stored before the origin was: which server it came from is not known. */
function parseStored(value: string): { origin: string; token: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { origin, token } = parsed as { origin?: unknown; token?: unknown };
  return typeof origin === 'string' && typeof token === 'string' && token !== '' ? { origin, token } : undefined;
}

/** Edit session tokens live only here, one per project and clone, each with the origin of the server that issued it. */
export class TokenStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  /** Undefined when nothing is stored. `token` is there only when it came from `server`; no other server is sent it. */
  async read(projectId: string, cloneId: string, server: string | undefined): Promise<{ token?: string } | undefined> {
    const value = await this.secrets.get(editSessionSecretKey(projectId, cloneId));
    if (value === undefined || value === '') return undefined;
    const stored = parseStored(value);
    if (stored === undefined || server === undefined || stored.origin !== serverOrigin(server)) return {};
    return { token: stored.token };
  }

  async get(projectId: string, cloneId: string, server: string | undefined): Promise<string | undefined> {
    return (await this.read(projectId, cloneId, server))?.token;
  }

  async store(projectId: string, cloneId: string, server: string, token: string): Promise<void> {
    await this.secrets.store(editSessionSecretKey(projectId, cloneId), JSON.stringify({ origin: serverOrigin(server), token }));
  }

  async delete(projectId: string, cloneId: string): Promise<void> {
    await this.secrets.delete(editSessionSecretKey(projectId, cloneId));
  }
}
