import type { PublicListingReadClock } from '../../application/public-listing-read';

export class SystemPublicListingReadClock implements PublicListingReadClock {
  now(): Date {
    return new Date();
  }
}
