import {
  ApiError,
  deployCredentialEnd,
  type EndClassifier,
  type KeyVersion,
  type ServerClient,
  type SessionStatus,
} from '@sbuild/edit-client';
import { UsageError } from './args.js';
import { redeemedKeys } from './build-command.js';
import { credentialExpires } from './messages.js';
import { CLI_END_CLASSIFIER, type CliSession } from './session.js';

/** What `sbuild run` needs from the server, by a person's login or by a deploy credential (M14 design 5.6). */
export interface RunAccess {
  readonly kind: 'login' | 'credential';
  readonly classify: EndClassifier;
  /** The caller zeroes the keys. An abort between two requests sends no further one. */
  artifactKeys(projectId: string, signal?: AbortSignal): Promise<KeyVersion[]>;
  /** The lifetime as last known, without a request. */
  status(): SessionStatus;
  /** One check against the server. */
  check(): Promise<SessionStatus>;
  close(): Promise<void>;
}

export class LoginAccess implements RunAccess {
  readonly kind = 'login';
  readonly classify = CLI_END_CLASSIFIER;
  readonly #client: ServerClient;
  readonly #session: CliSession;

  constructor(client: ServerClient, session: CliSession) {
    this.#client = client;
    this.#session = session;
  }

  async artifactKeys(projectId: string, signal?: AbortSignal): Promise<KeyVersion[]> {
    const issued = await this.#client.issueBuildToken(this.#session.accessToken, projectId, 'run');
    signal?.throwIfAborted();
    const redeemed = await this.#client.redeemBuildToken(issued.token);
    if (redeemed.purpose !== 'run') {
      for (const k of redeemedKeys(redeemed)) k.fill(0);
      throw new ApiError('redeemBuildToken', 200, 'BAD_RESPONSE');
    }
    return redeemed.artifactKeys;
  }

  status(): SessionStatus {
    return this.#session.status();
  }

  check(): Promise<SessionStatus> {
    return this.#session.check();
  }

  close(): Promise<void> {
    return this.#session.logout();
  }
}

export class CredentialAccess implements RunAccess {
  readonly kind = 'credential';
  readonly classify = deployCredentialEnd;
  readonly #client: ServerClient;
  /** A string cannot be wiped; it lives as long as the checks need it (L3). */
  readonly #secret: string;
  readonly #projectId: string;
  readonly #now: () => number;
  #status: SessionStatus;
  /** When the request that brought #status started. */
  #askedAt: number;

  private constructor(client: ServerClient, secret: string, projectId: string, now: () => number, status: SessionStatus, askedAt: number) {
    this.#client = client;
    this.#secret = secret;
    this.#projectId = projectId;
    this.#now = now;
    this.#status = status;
    this.#askedAt = askedAt;
  }

  /** Asks the server about the credential first, so one of another project redeems nothing. */
  static async open(client: ServerClient, secret: string, projectId: string, now: () => number): Promise<CredentialAccess> {
    const askedAt = now();
    const info = await client.deployCredentialStatus(secret);
    if (info.projectId !== projectId) throw new UsageError('이 봉인 파일의 프로젝트에서 만든 배포 자격 증명이 아닙니다');
    return new CredentialAccess(client, secret, projectId, now, info, askedAt);
  }

  async artifactKeys(projectId: string): Promise<KeyVersion[]> {
    const redeemed = await this.#client.redeemDeployCredential(this.#secret);
    if (redeemed.projectId !== projectId || projectId !== this.#projectId) {
      for (const k of redeemed.artifactKeys) k.key.fill(0);
      throw new ApiError('redeemDeployCredential', 200, 'BAD_RESPONSE');
    }
    return redeemed.artifactKeys;
  }

  /** The server's expiresInSec is as old as its request: counted from now it would end the run late. */
  status(): SessionStatus {
    const elapsedSec = Math.ceil((this.#now() - this.#askedAt) / 1000);
    return { ...this.#status, expiresInSec: Math.max(0, this.#status.expiresInSec - Math.max(0, elapsedSec)) };
  }

  async check(): Promise<SessionStatus> {
    const askedAt = this.#now();
    this.#status = await this.#client.deployCredentialStatus(this.#secret);
    this.#askedAt = askedAt;
    return this.#status;
  }

  /** Nothing to log out of: the credential lives on for the next start. */
  async close(): Promise<void> {}
}

const DAY_MS = 86_400_000;
export const EXPIRY_WARN_MS = 14 * DAY_MS;
export const EXPIRY_WARN_EVERY_MS = DAY_MS;

/** Tells how many days are left, from EXPIRY_WARN_MS on, at the first status and then once a day. */
export function expiryWarner(now: () => number, write: (text: string) => void): (s: SessionStatus) => void {
  let last: number | undefined;
  return (s) => {
    const left = s.expiresInSec * 1000;
    const t = now();
    if (left > EXPIRY_WARN_MS || (last !== undefined && t - last < EXPIRY_WARN_EVERY_MS)) return;
    last = t;
    write(`${credentialExpires(Math.max(1, Math.ceil(left / DAY_MS)))}\n`);
  };
}
