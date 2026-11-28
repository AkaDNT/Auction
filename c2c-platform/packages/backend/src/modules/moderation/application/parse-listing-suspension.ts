import { InvalidListingSuspensionInputError } from './listing-suspension';
import type { ListingSuspensionCommand } from './listing-suspension';

export function parseListingSuspension(body: unknown): ListingSuspensionCommand {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidListingSuspensionInputError();
  }
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, 'testData') || !Object.hasOwn(value, 'reason') ||
      value.testData !== true || typeof value.reason !== 'string') {
    throw new InvalidListingSuspensionInputError();
  }
  const reason = value.reason.trim();
  const length = [...reason].length;
  if (length < 10 || length > 1_000) throw new InvalidListingSuspensionInputError();
  return { testData: true, reason };
}
