export type ProviderTokenBundle = {
  schemaVersion: 1;
  provider: string;
  subject: string;
  accessToken: string;
  idToken: string;
  refreshToken: string;
  providerUsername?: string;
};

export function parseProviderTokenBundle(bytes: Buffer): ProviderTokenBundle {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch {
    throw new Error('Provider token bundle is invalid.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Provider token bundle is invalid.');
  const data = parsed as Record<string, unknown>;
  if (data.schemaVersion !== 1 || ['provider', 'subject', 'accessToken', 'idToken', 'refreshToken']
    .some((key) => typeof data[key] !== 'string' || !String(data[key]).trim())) {
    throw new Error('Provider token bundle is invalid.');
  }
  if (data.providerUsername !== undefined && (typeof data.providerUsername !== 'string' ||
      data.providerUsername.length === 0 || data.providerUsername.length > 128 || /[\s\p{Cc}]/u.test(data.providerUsername))) {
    throw new Error('Provider token bundle is invalid.');
  }
  return { schemaVersion: 1, provider: data.provider as string, subject: data.subject as string,
    accessToken: data.accessToken as string, idToken: data.idToken as string, refreshToken: data.refreshToken as string,
    ...(typeof data.providerUsername === 'string' ? { providerUsername: data.providerUsername } : {}) };
}
