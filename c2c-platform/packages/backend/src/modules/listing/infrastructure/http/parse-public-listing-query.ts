import { BadRequestException } from '@nestjs/common';

import type {
  PublicListingFilters,
  PublicListingPosition,
} from '../../application/public-listing-read';

export type ParsedPublicListingQuery = {
  filters: PublicListingFilters;
  limit: number;
  after?: PublicListingPosition;
};

export type PublicListingCursor = {
  version: 1;
  filters: PublicListingFilters;
  after: PublicListingPosition;
};

const allowedKeys = new Set(['category', 'condition', 'minPrice', 'maxPrice', 'limit', 'cursor']);
const codePattern = /^[a-z][a-z0-9-]{0,63}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const maximumPrice = 1_000_000_000_000n;

function invalidInput(): never {
  throw new BadRequestException();
}

function optionalSingleValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return invalidInput();
  return value;
}

function parseCode(value: unknown): string | undefined {
  const parsed = optionalSingleValue(value);
  if (parsed === undefined) return undefined;
  if (!codePattern.test(parsed)) return invalidInput();
  return parsed;
}

function parsePrice(value: unknown): string | undefined {
  const parsed = optionalSingleValue(value);
  if (parsed === undefined) return undefined;
  if (!/^(0|[1-9]\d{0,12})$/.test(parsed) || BigInt(parsed) > maximumPrice) return invalidInput();
  return parsed;
}

function decodeCursor(value: string, filters: PublicListingFilters): PublicListingPosition {
  try {
    const json = Buffer.from(value, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== value) return invalidInput();
    const cursor = JSON.parse(json) as Partial<PublicListingCursor>;
    if (!cursor || typeof cursor !== 'object' || cursor.version !== 1 ||
        !cursor.after || typeof cursor.after !== 'object' ||
        !cursor.filters || typeof cursor.filters !== 'object') return invalidInput();
    const cursorKeys = Object.keys(cursor).sort().join(',');
    const afterKeys = Object.keys(cursor.after).sort().join(',');
    if (cursorKeys !== 'after,filters,version' || afterKeys !== 'publicationId,publishedAt') return invalidInput();
    if (JSON.stringify(cursor.filters) !== JSON.stringify(filters)) return invalidInput();
    const publishedAt = cursor.after.publishedAt;
    const millisecondTimestamp = typeof publishedAt === 'string'
      ? publishedAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z')
      : '';
    const parsedTimestamp = new Date(millisecondTimestamp);
    // PostgreSQL's AD calendar starts at year 0001.
    if (typeof publishedAt !== 'string' || !timestampPattern.test(publishedAt) || publishedAt.startsWith('0000-') ||
        Number.isNaN(parsedTimestamp.getTime()) || parsedTimestamp.toISOString() !== millisecondTimestamp ||
        typeof cursor.after.publicationId !== 'string' || !uuidPattern.test(cursor.after.publicationId)) return invalidInput();
    return cursor.after;
  } catch {
    return invalidInput();
  }
}

export function parsePublicListingQuery(query: Record<string, unknown>): ParsedPublicListingQuery {
  if (Object.keys(query).some((key) => !allowedKeys.has(key))) return invalidInput();
  const category = parseCode(query.category);
  const condition = parseCode(query.condition);
  const minPrice = parsePrice(query.minPrice);
  const maxPrice = parsePrice(query.maxPrice);
  const filters: PublicListingFilters = {
    ...(category !== undefined ? { category } : {}),
    ...(condition !== undefined ? { condition } : {}),
    ...(minPrice !== undefined ? { minPrice } : {}),
    ...(maxPrice !== undefined ? { maxPrice } : {}),
  };
  if (filters.minPrice !== undefined && filters.maxPrice !== undefined &&
      BigInt(filters.minPrice) > BigInt(filters.maxPrice)) return invalidInput();

  const rawLimit = optionalSingleValue(query.limit);
  const limit = rawLimit === undefined ? 20 : /^(?:[1-9]|[1-4]\d|50)$/.test(rawLimit) ? Number(rawLimit) : invalidInput();
  const rawCursor = optionalSingleValue(query.cursor);
  if (rawCursor !== undefined && rawCursor.length > 1024) return invalidInput();
  return {
    filters,
    limit,
    ...(rawCursor !== undefined ? { after: decodeCursor(rawCursor, filters) } : {}),
  };
}

export function encodePublicListingCursor(cursor: PublicListingCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}
