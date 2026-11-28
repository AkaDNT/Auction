export class InvalidSellerInputError extends Error {
  readonly code = 'INVALID_SELLER_INPUT';
  constructor() { super('Seller command input is invalid.'); this.name = 'InvalidSellerInputError'; }
}
export type SellerSubmission = { testData: true; fakeDisplayName: string; fakeDescription: string; expectedVersion: string | null };
export type SellerReview = { testData: true; profileVersion: string; decision: 'APPROVED' | 'REJECTED'; reason: string };
function fields(body: unknown, names: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).length !== names.length || names.some(name => !Object.hasOwn(body, name))) throw new InvalidSellerInputError();
  return body as Record<string, unknown>;
}
function text(value: unknown, minimum: number, maximum: number): string {
  if (typeof value !== 'string') throw new InvalidSellerInputError();
  const normalized = value.trim();
  const length = [...normalized].length;
  if (length < minimum || length > maximum) throw new InvalidSellerInputError();
  return normalized;
}
function version(value: unknown, needsIncrement = false): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) ||
    BigInt(value) > (needsIncrement ? 9223372036854775806n : 9223372036854775807n)) throw new InvalidSellerInputError();
  return value;
}
export function parseSellerSubmission(body: unknown): SellerSubmission {
  const data = fields(body, ['testData', 'fakeDisplayName', 'fakeDescription', 'expectedVersion']);
  if (data.testData !== true) throw new InvalidSellerInputError();
  return { testData: true, fakeDisplayName: text(data.fakeDisplayName, 3, 80), fakeDescription: text(data.fakeDescription, 10, 2000),
    expectedVersion: data.expectedVersion === null ? null : version(data.expectedVersion, true) };
}
export function parseSellerReview(body: unknown): SellerReview {
  const data = fields(body, ['testData', 'profileVersion', 'decision', 'reason']);
  if (data.testData !== true || (data.decision !== 'APPROVED' && data.decision !== 'REJECTED')) throw new InvalidSellerInputError();
  return { testData: true, profileVersion: version(data.profileVersion), decision: data.decision, reason: text(data.reason, 10, 1000) };
}
