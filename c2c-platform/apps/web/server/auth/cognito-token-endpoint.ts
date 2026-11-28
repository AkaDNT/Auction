import 'server-only';

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const awsRegionPattern = /^[a-z0-9]+(?:-[a-z0-9]+)+-\d$/;
const cognitoManagedLoginHostPattern = /^[a-z0-9][a-z0-9-]{0,62}\.auth\.([a-z0-9-]+)\.amazoncognito\.com$/;

export function cognitoTokenEndpoint(env: NodeJS.ProcessEnv = process.env): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(env.COGNITO_TOKEN_ENDPOINT ?? '');
  } catch {
    throw new Error('Cognito token endpoint configuration is invalid.');
  }

  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== '/oauth2/token') {
    throw new Error('Cognito token endpoint configuration is invalid.');
  }

  if (env.IDENTITY_MODE === 'local' && endpoint.protocol === 'http:' &&
      loopbackHosts.has(endpoint.hostname)) {
    return endpoint;
  }

  const region = env.AWS_REGION ?? '';
  const managedLoginHost = cognitoManagedLoginHostPattern.exec(endpoint.hostname);
  if (env.IDENTITY_MODE === 'sandbox' && endpoint.protocol === 'https:' && !endpoint.port &&
      awsRegionPattern.test(region) && managedLoginHost?.[1] === region) {
    return endpoint;
  }

  throw new Error('Cognito token endpoint configuration is invalid.');
}
