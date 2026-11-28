export type LoginCallbackInput = { state: string; binding: string; code: string };
export function parseLoginCallback(value: unknown): LoginCallbackInput {
  const fail = () => new Error('Login callback input is invalid.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail();
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !['state', 'binding', 'code'].includes(key)) ||
      typeof data.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.state) ||
      typeof data.binding !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.binding) ||
      typeof data.code !== 'string' || !data.code.trim() || data.code.length > 8192) throw fail();
  return { state: data.state, binding: data.binding, code: data.code };
}
