import { createHash, timingSafeEqual } from 'node:crypto';

export class LocalServiceAuth {
  private readonly digest: Buffer;
  constructor(credential: string | undefined, mode: string) {
    if (!['local', 'sandbox'].includes(mode) || !credential || !/^[A-Za-z0-9_-]{43,1024}$/.test(credential)) {
      throw new Error('Local service authentication configuration is invalid.');
    }
    this.digest = createHash('sha256').update(credential).digest();
  }
  assertAuthorized(supplied: unknown): void {
    if (typeof supplied !== 'string' || supplied.length > 1024 ||
        !timingSafeEqual(this.digest, createHash('sha256').update(supplied).digest())) {
      throw new Error('Service authentication failed.');
    }
  }
}
