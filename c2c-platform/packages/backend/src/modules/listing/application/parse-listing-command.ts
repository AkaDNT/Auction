export class InvalidListingInputError extends Error {
  readonly code = 'INVALID_LISTING_INPUT';
  constructor() { super('Listing command input is invalid.'); this.name = 'InvalidListingInputError'; }
}

export type CreateListingDraftInput = {
  title: string;
  description: string;
  categoryCode: string;
  conditionCode: string;
};

export type EditListingDraftInput = CreateListingDraftInput & {
  expectedVersion: string;
  expectedManifestRevision?: string;
};

export type SubmitListingForReviewInput = {
  expectedVersion: string;
  expectedManifestRevision: string;
};

export type ReserveListingUploadInput = {
  expectedVersion: string;
  expectedManifestRevision: string;
  sizeBytes: number;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  sha256: string;
};

export type SetListingMediaInput = {
  expectedVersion: string;
  expectedManifestRevision: string;
  assetIds: string[];
};

function exactFields(body: unknown, names: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InvalidListingInputError();
  const data = body as Record<string, unknown>;
  if (Object.keys(data).length !== names.length || names.some(name => !Object.hasOwn(data, name))) {
    throw new InvalidListingInputError();
  }
  return data;
}

function text(value: unknown, minimum: number, maximum: number): string {
  if (typeof value !== 'string') throw new InvalidListingInputError();
  const normalized = value.trim();
  const codePoints = [...normalized].length;
  if (codePoints < minimum || codePoints > maximum) throw new InvalidListingInputError();
  return normalized;
}

function code(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 80 || value.trim() !== value) {
    throw new InvalidListingInputError();
  }
  return value;
}

function isPositivePostgresBigint(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < 19 || value <= '9223372036854775807');
}

export function parseCreateListingDraft(body: unknown): CreateListingDraftInput {
  const data = exactFields(body, ['title', 'description', 'categoryCode', 'conditionCode']);
  return {
    title: text(data.title, 5, 120),
    description: text(data.description, 20, 5000),
    categoryCode: code(data.categoryCode),
    conditionCode: code(data.conditionCode),
  };
}

export function parseEditListingDraft(body: unknown): EditListingDraftInput {
  const hasManifestRevision = !!body && typeof body === 'object' && !Array.isArray(body) &&
    Object.hasOwn(body, 'expectedManifestRevision');
  const data = exactFields(body, hasManifestRevision
    ? ['expectedVersion', 'expectedManifestRevision', 'title', 'description', 'categoryCode', 'conditionCode']
    : ['expectedVersion', 'title', 'description', 'categoryCode', 'conditionCode']);
  if (!isPositivePostgresBigint(data.expectedVersion)) {
    throw new InvalidListingInputError();
  }
  if (hasManifestRevision && !isPositivePostgresBigint(data.expectedManifestRevision)) {
    throw new InvalidListingInputError();
  }
  return {
    expectedVersion: data.expectedVersion,
    ...(hasManifestRevision ? { expectedManifestRevision: data.expectedManifestRevision as string } : {}),
    title: text(data.title, 5, 120),
    description: text(data.description, 20, 5000),
    categoryCode: code(data.categoryCode),
    conditionCode: code(data.conditionCode),
  };
}

export function parseSubmitListingForReview(body: unknown): SubmitListingForReviewInput {
  const data = exactFields(body, ['expectedVersion', 'expectedManifestRevision']);
  if (!isPositivePostgresBigint(data.expectedVersion) ||
    !isPositivePostgresBigint(data.expectedManifestRevision)) {
    throw new InvalidListingInputError();
  }
  return { expectedVersion: data.expectedVersion, expectedManifestRevision: data.expectedManifestRevision };
}

export function parseReserveListingUpload(body: unknown): ReserveListingUploadInput {
  const data = exactFields(body, [
    'expectedVersion', 'expectedManifestRevision', 'sizeBytes', 'contentType', 'sha256',
  ]);
  if (!isPositivePostgresBigint(data.expectedVersion) ||
    !isPositivePostgresBigint(data.expectedManifestRevision) ||
    typeof data.sizeBytes !== 'number' || !Number.isSafeInteger(data.sizeBytes) ||
    data.sizeBytes < 1 || data.sizeBytes > 8_388_608 ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(data.contentType as string) ||
    typeof data.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(data.sha256)) {
    throw new InvalidListingInputError();
  }
  return {
    expectedVersion: data.expectedVersion,
    expectedManifestRevision: data.expectedManifestRevision,
    sizeBytes: data.sizeBytes,
    contentType: data.contentType as ReserveListingUploadInput['contentType'],
    sha256: data.sha256,
  };
}

export function parseSetListingMedia(body: unknown): SetListingMediaInput {
  const data = exactFields(body, ['expectedVersion', 'expectedManifestRevision', 'assetIds']);
  const assetIds = Array.isArray(data.assetIds) && data.assetIds.every(id => typeof id === 'string')
    ? data.assetIds.map(id => id.toLowerCase()) : null;
  if (!isPositivePostgresBigint(data.expectedVersion) ||
    !isPositivePostgresBigint(data.expectedManifestRevision) || !assetIds ||
    assetIds.length > 8 || assetIds.some(id => typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) ||
    new Set(assetIds).size !== assetIds.length) {
    throw new InvalidListingInputError();
  }
  return {
    expectedVersion: data.expectedVersion,
    expectedManifestRevision: data.expectedManifestRevision,
    assetIds,
  };
}
