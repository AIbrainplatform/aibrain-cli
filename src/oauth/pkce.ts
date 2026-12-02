import { createHash, randomBytes } from 'node:crypto';

export type Pkce = { verifier: string; challenge: string; method: 'S256' };

/** RFC 7636: 32 random bytes -> 43-char base64url verifier; S256 challenge. */
export function createPkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: computeChallenge(verifier), method: 'S256' };
}

export function computeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function randomState(): string {
  return randomBytes(24).toString('base64url');
}
