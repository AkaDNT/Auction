import type { StoreLoginAttempt } from '../database/store-login-attempt';

export class StartLoginAttempt {
  private readonly authorizationEndpoint: URL;
  constructor(private readonly store: StoreLoginAttempt, tokenEndpoint: string,
    private readonly clientId: string, private readonly redirectUri: string) {
    const endpoint = new URL(tokenEndpoint);
    const redirect = new URL(redirectUri);
    const safe = (url: URL) => !url.username && !url.password && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
    if (!safe(endpoint) || endpoint.pathname !== '/oauth2/token' || endpoint.search ||
        !safe(redirect) || !clientId.trim()) throw new Error('Login authorization configuration is invalid.');
    this.authorizationEndpoint = new URL('/oauth2/authorize', endpoint);
  }
  async execute(binding: string): Promise<{ state: string; authorizationUrl: string }> {
    const attempt = await this.store.execute(binding);
    const url = new URL(this.authorizationEndpoint);
    url.search = new URLSearchParams({ response_type: 'code', client_id: this.clientId,
      redirect_uri: this.redirectUri, scope: 'openid email aws.cognito.signin.user.admin', state: attempt.state,
      nonce: attempt.nonce, code_challenge_method: 'S256', code_challenge: attempt.challenge }).toString();
    return { state: attempt.state, authorizationUrl: url.toString() };
  }
}
