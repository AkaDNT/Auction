export function internalListenerConfig(env: NodeJS.ProcessEnv): { host: string; port: number } {
  const port = Number(env.INTERNAL_API_PORT ?? 4001);
  const publicPort = Number(env.API_PORT ?? env.PORT ?? 4000);
  if (!['local', 'sandbox'].includes(env.IDENTITY_MODE ?? '') || !Number.isInteger(port) || port < 1 ||
      port > 65535 || port === publicPort) {
    throw new Error('Internal listener configuration is invalid.');
  }
  return { host: '127.0.0.1', port };
}
