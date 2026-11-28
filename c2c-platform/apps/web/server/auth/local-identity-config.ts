import 'server-only';

export function localIdentityConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.IDENTITY_MODE;
  if (mode !== 'local' && mode !== 'sandbox') throw new Error('Local identity is disabled.');
  const origin = new URL(env.WEB_ORIGIN ?? '');
  const internal = new URL(env.INTERNAL_IDENTITY_BASE_URL ?? '');
  const credential = env.INTERNAL_SERVICE_CREDENTIAL ?? '';
  if (origin.origin !== env.WEB_ORIGIN || origin.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) ||
      internal.protocol !== 'http:' || internal.hostname !== '127.0.0.1' || internal.pathname !== '/' ||
      internal.username || internal.password || internal.search || internal.hash ||
      !/^[A-Za-z0-9_-]{43,1024}$/.test(credential)) throw new Error('Local identity configuration is invalid.');
  return { mode, origin, internal, credential };
}
