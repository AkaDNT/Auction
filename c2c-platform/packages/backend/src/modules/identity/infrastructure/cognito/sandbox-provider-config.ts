export function assertSandboxProviderConfig(env: NodeJS.ProcessEnv): void {
  try {
    const region = env.AWS_REGION?.trim() ?? '';
    const issuer = new URL(env.COGNITO_ISSUER ?? '');
    const jwks = new URL(env.COGNITO_JWKS_URI ?? '');
    const tokenEndpoint = new URL(env.COGNITO_TOKEN_ENDPOINT ?? '');
    const redirect = new URL(env.COGNITO_REDIRECT_URI ?? '');
    const webOrigin = new URL(env.WEB_ORIGIN ?? '');
    const issuerMatch = /^cognito-idp\.([a-z0-9-]+)\.amazonaws\.com$/.exec(issuer.hostname);
    const poolMatch = /^\/([a-z0-9-]+_[A-Za-z0-9]+)$/.exec(issuer.pathname);
    const loginMatch = /^[a-z0-9][a-z0-9-]{0,62}\.auth\.([a-z0-9-]+)\.amazoncognito\.com$/.exec(tokenEndpoint.hostname);
    const loopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const clean = (url: URL) => !url.username && !url.password && !url.search && !url.hash;
    if (env.IDENTITY_MODE !== 'sandbox' || !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) ||
        issuer.protocol !== 'https:' || !clean(issuer) || issuerMatch?.[1] !== region ||
        poolMatch?.[1].split('_')[0] !== region ||
        jwks.href !== `${issuer.href.replace(/\/$/, '')}/.well-known/jwks.json` ||
        !/^[A-Za-z0-9]+$/.test(env.COGNITO_CLIENT_ID ?? '') ||
        tokenEndpoint.protocol !== 'https:' || !clean(tokenEndpoint) ||
        tokenEndpoint.pathname !== '/oauth2/token' || loginMatch?.[1] !== region ||
        redirect.protocol !== 'http:' || !loopback(redirect) || !clean(redirect) ||
        redirect.pathname !== '/api/auth/callback' || redirect.origin !== webOrigin.origin ||
        webOrigin.protocol !== 'http:' || !loopback(webOrigin) || !clean(webOrigin) ||
        webOrigin.pathname !== '/' || webOrigin.port !== '3000') {
      throw new Error();
    }
  } catch {
    throw new Error('Sandbox Cognito provider configuration is invalid.');
  }
}
