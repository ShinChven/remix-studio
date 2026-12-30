import crypto from 'node:crypto';

/** Whether this verifier is the one an S256 code challenge was made from (RFC 7636). */
export function verifyCodeChallenge(codeVerifier: string, codeChallenge: string): boolean {
  const hash = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return hash === codeChallenge;
}
