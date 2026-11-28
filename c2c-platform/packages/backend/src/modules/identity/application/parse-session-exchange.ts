export type SessionExchangeInput = {
  idToken: string; accessToken: string; refreshToken: string; nonce: string;
};
export function parseSessionExchange(input: unknown): SessionExchangeInput {
  const invalid = () => new Error('Session exchange input is invalid.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const data = input as Record<string, unknown>;
  const fields = ['idToken', 'accessToken', 'refreshToken', 'nonce'];
  if (Object.keys(data).some((key) => !fields.includes(key)) || fields.some((key) =>
    typeof data[key] !== 'string' || !String(data[key]).trim() || String(data[key]).length > (key === 'nonce' ? 256 : 16384))) throw invalid();
  return { idToken: data.idToken as string, accessToken: data.accessToken as string,
    refreshToken: data.refreshToken as string, nonce: data.nonce as string };
}
