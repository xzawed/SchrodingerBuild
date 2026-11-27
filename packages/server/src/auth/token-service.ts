import { jwtVerify, SignJWT } from 'jose';
import { deriveSubkey, type KeyProvider } from '../keys/key-provider.js';
import { AuthError } from './auth-service.js';

export interface AccessClaims {
  userId: string;
  role: 'admin' | 'developer';
  /** Epoch seconds of the password + OTP login; absent on tokens issued by refresh. */
  loginAt?: number;
  /** users.session_epoch when the token was issued; 0 for tokens without the `sep` claim. */
  sessionEpoch: number;
}

const ALG = 'HS256';
const PURPOSE = 'access-token-v1';

export class TokenService {
  readonly #keys: KeyProvider;
  readonly #ttlSec: number;

  constructor(keys: KeyProvider, ttlSec: number) {
    this.#keys = keys;
    this.#ttlSec = ttlSec;
  }

  async issue(claims: AccessClaims, now: Date = new Date()): Promise<{ token: string; expiresAt: Date }> {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + this.#ttlSec;
    const token = await new SignJWT({
      role: claims.role,
      sep: claims.sessionEpoch,
      ...(claims.loginAt !== undefined && { lat: claims.loginAt }),
    })
      .setProtectedHeader({ alg: ALG })
      .setSubject(claims.userId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.#signingKey());
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verify(token: string): Promise<AccessClaims> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.#signingKey(), {
        algorithms: [ALG],
        requiredClaims: ['sub', 'iat', 'exp'],
      }));
    } catch {
      throw new AuthError('INVALID_TOKEN');
    }
    const { sub, role, lat, sep } = payload;
    if (typeof sub !== 'string' || (role !== 'admin' && role !== 'developer')) {
      throw new AuthError('INVALID_TOKEN');
    }
    // Tokens issued before the claim existed carry none: they last until the first revocation.
    const sessionEpoch = Number.isInteger(sep) && (sep as number) >= 0 ? (sep as number) : 0;
    return { userId: sub, role, sessionEpoch, ...(Number.isInteger(lat) && { loginAt: lat as number }) };
  }

  #signingKey(): Uint8Array {
    return deriveSubkey(this.#keys.current(), PURPOSE);
  }
}
