export const PUBLIC_LISTING_READ_PORT = Symbol('PUBLIC_LISTING_READ_PORT');
export const PUBLIC_LISTING_READ_CLOCK = Symbol('PUBLIC_LISTING_READ_CLOCK');

export type PublicListing = {
  publicationId: string;
  title: string;
  description: string;
  categoryCode: string;
  conditionCode: string;
  currentPrice: string;
  auctionStatus: 'SCHEDULED' | 'LIVE';
  startsAt: string;
  endsAt: string;
  publishedAt: string;
};

export type PublicListingFilters = {
  category?: string;
  condition?: string;
  minPrice?: string;
  maxPrice?: string;
};

export type PublicListingPosition = {
  publishedAt: string;
  publicationId: string;
};

export type PublicListingPageQuery = {
  filters: PublicListingFilters;
  limit: number;
  after?: PublicListingPosition;
};

export type PublicListingPage = {
  items: PublicListing[];
  hasMore: boolean;
};

export interface PublicListingReadPort {
  findVisibleByPublicationId(publicationId: string): Promise<PublicListing | null>;
  findVisiblePage(query: PublicListingPageQuery): Promise<PublicListingPage>;
}

export interface PublicListingReadClock {
  now(): Date;
}

export class PublicListingNotFoundError extends Error {
  constructor() {
    super('Public listing not found.');
    this.name = 'PublicListingNotFoundError';
  }
}

export class PublicListingReadClosedError extends Error {
  constructor() {
    super('Public listing reads are closed outside operating hours.');
    this.name = 'PublicListingReadClosedError';
  }
}

export class PublicListingReadUnavailableError extends Error {}

export function isPublicReadOperatingAt(time: Date): boolean {
  if (Number.isNaN(time.getTime())) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(time);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  const minuteOfDay = hour * 60 + minute;
  return minuteOfDay >= 9 * 60 && minuteOfDay < 23 * 60;
}

export class ReadPublicListingDetail {
  constructor(
    private readonly reader: PublicListingReadPort,
    private readonly clock: PublicListingReadClock,
  ) {}

  async execute(publicationId: string): Promise<PublicListing> {
    if (!isPublicReadOperatingAt(this.clock.now())) throw new PublicListingReadClosedError();
    const listing = await this.reader.findVisibleByPublicationId(publicationId);
    if (!listing) throw new PublicListingNotFoundError();
    return listing;
  }
}

export class ReadPublicListingCollection {
  constructor(
    private readonly reader: PublicListingReadPort,
    private readonly clock: PublicListingReadClock,
  ) {}

  async execute(query: PublicListingPageQuery): Promise<PublicListingPage> {
    if (!isPublicReadOperatingAt(this.clock.now())) throw new PublicListingReadClosedError();
    return this.reader.findVisiblePage(query);
  }
}
