import { IdentityProviderUnavailableError } from '../../application/errors/identity-verification.errors';

export type RefreshTokenResponse = { accessToken: string; idToken: string; refreshToken?: string };
export type AuthorizationCodeTokenResponse = RefreshTokenResponse & { refreshToken: string };

export class CognitoRefreshClient {
  async exchangeCode(code: string, verifier: string, redirectUri: string): Promise<AuthorizationCodeTokenResponse> {
    if (!code || !verifier || !redirectUri) throw new Error('Authorization code exchange input is invalid.');
    let redirect: URL;
    try { redirect = new URL(redirectUri); } catch { throw new Error('Authorization code redirect configuration is invalid.'); }
    const local = this.mode !== 'production' && redirect.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
    if ((!local && redirect.protocol !== 'https:') || redirect.username || redirect.password || redirect.hash) {
      throw new Error('Authorization code redirect configuration is invalid.');
    }
    const response = await this.requestTokens(new URLSearchParams({ grant_type: 'authorization_code',
      client_id: this.clientId, code, code_verifier: verifier, redirect_uri: redirectUri }));
    if (!response.refreshToken) throw new Error('Provider refresh response is invalid.');
    return response as AuthorizationCodeTokenResponse;
  }
  constructor(private readonly endpoint: string, private readonly clientId: string,
    private readonly mode: 'local' | 'sandbox' | 'production') {
    const url = new URL(endpoint);
    const local = mode === 'local' && url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (!clientId.trim() || !['local', 'sandbox', 'production'].includes(mode) ||
        (!local && url.protocol !== 'https:') || url.username || url.password || url.hash || url.search ||
        url.pathname !== '/oauth2/token') throw new Error('Refresh client configuration is invalid.');
  }
  async refresh(refreshToken: string): Promise<RefreshTokenResponse> {
    if (!refreshToken) throw new Error('Refresh token is required.');
    return this.requestTokens(new URLSearchParams({ grant_type: 'refresh_token',
      client_id: this.clientId, refresh_token: refreshToken }));
  }
  private async requestTokens(requestBody: URLSearchParams): Promise<RefreshTokenResponse> {
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: requestBody,
      });
    } catch {
      throw new Error('Provider refresh outcome is unknown.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 500) throw new IdentityProviderUnavailableError();
      throw new Error('Provider refresh was rejected.');
    }
    let body: unknown;
    try { body = await readBoundedJson(response); } catch { throw new Error('Provider refresh response is invalid.'); }
    if (!body || typeof body !== 'object') throw new Error('Provider refresh response is invalid.');
    const fields = body as Record<string, unknown>;
    if (fields.token_type !== 'Bearer' ||
        ['access_token', 'id_token'].some((key) => typeof fields[key] !== 'string' || !fields[key]) ||
        (fields.refresh_token !== undefined && (typeof fields.refresh_token !== 'string' || !fields.refresh_token))) {
      throw new Error('Provider refresh response is invalid.');
    }
    return { accessToken: fields.access_token as string, idToken: fields.id_token as string,
      ...(fields.refresh_token === undefined ? {} : { refreshToken: fields.refresh_token as string }) };
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > 131072) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(result.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}
