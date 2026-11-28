import { createHash, timingSafeEqual } from 'node:crypto';
import { InvalidSessionCsrfError } from './errors/session-csrf.errors';

export function verifySessionCsrf(origin: unknown, configuredOrigin: string,
  suppliedToken: unknown, expectedTokenHash: string): void {
  const invalid = () => new InvalidSessionCsrfError();
  let configured: URL;
  try { configured = new URL(configuredOrigin); } catch { throw invalid(); }
  if (configured.origin !== configuredOrigin || !['http:', 'https:'].includes(configured.protocol) ||
      configured.username || configured.password || typeof origin !== 'string' || origin !== configuredOrigin ||
      typeof suppliedToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(suppliedToken) ||
      !/^[a-f0-9]{64}$/.test(expectedTokenHash)) throw invalid();
  const actual = createHash('sha256').update(suppliedToken).digest();
  if (!timingSafeEqual(actual, Buffer.from(expectedTokenHash, 'hex'))) throw invalid();
}
