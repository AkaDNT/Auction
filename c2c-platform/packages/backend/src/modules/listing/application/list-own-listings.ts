import type { ListingUnitOfWork } from './listing-unit-of-work';
import { InvalidListingInputError } from './parse-listing-command';
import { ListingSessionUnavailableError } from './listing-command.errors';

export type OwnListingsCursor = { updatedAt: string; listingId: string };
export type OwnListing = {
  listingId: string;
  status: string;
  version: string;
  currentContentVersion: string;
  title: string;
  description: string;
  categoryCode: string;
  conditionCode: string;
  createdAt: string;
  updatedAt: string;
};
export type OwnListingPage = { items: OwnListing[]; nextCursor: string | null };

export function parseOwnListingsCursor(value: unknown): OwnListingsCursor | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new InvalidListingInputError();
  }
  try {
    const json = Buffer.from(value, 'base64url').toString('utf8');
    if (Buffer.from(json).toString('base64url') !== value) throw new Error();
    const data = JSON.parse(json) as Record<string, unknown>;
    if (!data || Array.isArray(data) || Object.keys(data).length !== 2 ||
      typeof data.updatedAt !== 'string' || Number.isNaN(Date.parse(data.updatedAt)) ||
      typeof data.listingId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.listingId)) {
      throw new Error();
    }
    return { updatedAt: data.updatedAt, listingId: data.listingId };
  } catch {
    throw new InvalidListingInputError();
  }
}

export class ListOwnListings {
  constructor(private readonly unitOfWork: ListingUnitOfWork) {}

  async execute(userId: string, requestedLimit?: unknown, rawCursor?: unknown): Promise<OwnListingPage> {
    const limit = requestedLimit === undefined ? 20 : requestedLimit;
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 50) {
      throw new InvalidListingInputError();
    }
    const cursor = parseOwnListingsCursor(rawCursor);
    return this.unitOfWork.execute(async transaction => {
      if (!await transaction.isAccountActive(userId)) throw new ListingSessionUnavailableError();
      return transaction.listOwnListings(userId, limit as number, cursor);
    });
  }
}

export function encodeOwnListingsCursor(cursor: OwnListingsCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}
