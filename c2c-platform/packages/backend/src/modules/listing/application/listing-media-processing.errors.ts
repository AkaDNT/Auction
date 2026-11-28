export class InvalidListingImageError extends Error {
  constructor() {
    super('The uploaded file is not an acceptable image.');
    this.name = 'InvalidListingImageError';
  }
}

export class MediaSourceIntegrityError extends Error {
  constructor() {
    super('The stored media source did not match its admitted identity.');
    this.name = 'MediaSourceIntegrityError';
  }
}

export class ListingMediaVariantIntegrityError extends Error {
  constructor() {
    super('The stored media variant did not match its expected identity.');
    this.name = 'ListingMediaVariantIntegrityError';
  }
}

export class ListingMediaProcessingUnavailableError extends Error {
  constructor() {
    super('Image processing is temporarily unavailable.');
    this.name = 'ListingMediaProcessingUnavailableError';
  }
}
