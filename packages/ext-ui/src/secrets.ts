import type * as vscode from 'vscode';
import { editSessionSecretKey } from './state-keys.js';

/** Edit session tokens live only here, one per project and clone. */
export class TokenStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  async get(projectId: string, cloneId: string): Promise<string | undefined> {
    const token = await this.secrets.get(editSessionSecretKey(projectId, cloneId));
    return token === '' ? undefined : token;
  }

  async store(projectId: string, cloneId: string, token: string): Promise<void> {
    await this.secrets.store(editSessionSecretKey(projectId, cloneId), token);
  }

  async delete(projectId: string, cloneId: string): Promise<void> {
    await this.secrets.delete(editSessionSecretKey(projectId, cloneId));
  }
}
