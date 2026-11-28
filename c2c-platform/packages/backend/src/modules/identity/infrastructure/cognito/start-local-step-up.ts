import type { StoreStepUpAttempt } from '../database/store-step-up-attempt';

export class StartLocalStepUp {
  private readonly endpoint: URL;
  constructor(private readonly store: StoreStepUpAttempt, tokenEndpoint: string,
    private readonly clientId: string, private readonly redirectUri: string,
    private readonly mode: 'local' | 'sandbox' = 'local') {
    const token = new URL(tokenEndpoint);
    const redirect = new URL(redirectUri);
    const loopback = (url: URL) => url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password && !url.search && !url.hash;
    const cognitoHttps = mode === 'sandbox' && token.protocol === 'https:' &&
      /^[-a-z0-9]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/.test(token.hostname) &&
      !token.username && !token.password && !token.search && !token.hash;
    if (!['local', 'sandbox'].includes(mode) || !(mode === 'local' ? loopback(token) : cognitoHttps) ||
      token.pathname !== '/oauth2/token' || !loopback(redirect) ||
      redirect.pathname !== '/api/auth/step-up/callback' || !clientId.trim()) throw new Error('Local step-up configuration is invalid.');
    this.endpoint = new URL('/oauth2/authorize', token);
  }
  async execute(credential: string, origin: unknown, csrfToken: unknown, binding: string) {
    const attempt = await this.store.execute(credential, origin, csrfToken, binding);
    const url = new URL(this.endpoint);
    url.search = new URLSearchParams({ response_type: 'code', client_id: this.clientId, redirect_uri: this.redirectUri,
      scope: 'openid email aws.cognito.signin.user.admin', state: attempt.state, nonce: attempt.nonce,
      code_challenge_method: 'S256',
      code_challenge: attempt.challenge, ...(this.mode === 'sandbox'
        ? { acr_values: 'urn:cognito:loa:4', max_age: '300' }
        : { prompt: 'login', max_age: '0' }) }).toString();
    return { state: attempt.state, authorizationUrl: url.href };
  }
}
