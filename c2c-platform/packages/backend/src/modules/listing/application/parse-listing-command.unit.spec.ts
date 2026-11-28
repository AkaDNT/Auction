import {
  InvalidListingInputError,
  parseCreateListingDraft,
  parseEditListingDraft,
  parseReserveListingUpload,
  parseSetListingMedia,
} from './parse-listing-command';
import { parseOwnListingsCursor } from './list-own-listings';

describe('parseCreateListingDraft', () => {
  it('normalizes the approved listing fields and counts Unicode code points', () => {
    expect(parseCreateListingDraft({
      title: '  Điện thoại 📱  ',
      description: `  ${'mô tả '.repeat(4)}  `,
      categoryCode: 'electronics',
      conditionCode: 'used-good',
    })).toEqual({
      title: 'Điện thoại 📱',
      description: 'mô tả '.repeat(4).trim(),
      categoryCode: 'electronics',
      conditionCode: 'used-good',
    });
  });

  it.each([
    null,
    [],
    { title: 'valid title', description: 'valid description long enough', categoryCode: 'electronics', conditionCode: 'used-good', ownerId: 'attacker' },
    { title: 'four', description: 'valid description long enough', categoryCode: 'electronics', conditionCode: 'used-good' },
    { title: 'valid title', description: 'too short', categoryCode: 'electronics', conditionCode: 'used-good' },
    { title: 'valid title', description: 'valid description long enough', categoryCode: '', conditionCode: 'used-good' },
  ])('rejects invalid or over-posted input: %j', input => {
    expect(() => parseCreateListingDraft(input)).toThrow(InvalidListingInputError);
  });
});

describe('parseEditListingDraft', () => {
  it('normalizes content and requires the expected aggregate version', () => {
    expect(parseEditListingDraft({
      expectedVersion: '7', title: '  Điện thoại 📱  ',
      description: `  ${'mô tả '.repeat(4)}  `, categoryCode: 'electronics', conditionCode: 'used-good',
    })).toEqual({
      expectedVersion: '7', title: 'Điện thoại 📱', description: 'mô tả '.repeat(4).trim(),
      categoryCode: 'electronics', conditionCode: 'used-good',
    });
  });

  it('accepts an optional manifest revision precondition without changing the content fields', () => {
    expect(parseEditListingDraft({
      expectedVersion: '7', expectedManifestRevision: '3', title: 'Valid title',
      description: 'A sufficiently long fixture description', categoryCode: 'electronics',
      conditionCode: 'used-good',
    })).toEqual({
      expectedVersion: '7', expectedManifestRevision: '3', title: 'Valid title',
      description: 'A sufficiently long fixture description', categoryCode: 'electronics',
      conditionCode: 'used-good',
    });
  });

  it('rejects a manifest revision above PostgreSQL BIGINT', () => {
    expect(() => parseEditListingDraft({
      expectedVersion: '1', expectedManifestRevision: '9223372036854775808',
      title: 'Valid title', description: 'A sufficiently long fixture description',
      categoryCode: 'electronics', conditionCode: 'used-good',
    })).toThrow(InvalidListingInputError);
  });

  it.each([
    { expectedVersion: 1, title: 'valid title', description: 'valid description long enough', categoryCode: 'electronics', conditionCode: 'used-good' },
    { expectedVersion: '0', title: 'valid title', description: 'valid description long enough', categoryCode: 'electronics', conditionCode: 'used-good' },
    { expectedVersion: '1', title: 'valid title', description: 'valid description long enough', categoryCode: 'electronics', conditionCode: 'used-good', status: 'APPROVED' },
  ])('rejects invalid edit input: %j', input => {
    expect(() => parseEditListingDraft(input)).toThrow(InvalidListingInputError);
  });
});

describe('parseReserveListingUpload', () => {
  it('accepts only bounded image metadata and canonical optimistic concurrency values', () => {
    expect(parseReserveListingUpload({
      expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 4096,
      contentType: 'image/webp', sha256: 'a'.repeat(64),
    })).toEqual({
      expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 4096,
      contentType: 'image/webp', sha256: 'a'.repeat(64),
    });
  });

  it.each([
    { expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 0, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 8388609, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 1, contentType: 'image/gif', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 1, contentType: 'image/png', sha256: 'A'.repeat(64) },
    { expectedVersion: '0', expectedManifestRevision: '4', sizeBytes: 1, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '0', sizeBytes: 1, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '9223372036854775808', expectedManifestRevision: '4', sizeBytes: 1, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '9223372036854775808', sizeBytes: 1, contentType: 'image/png', sha256: 'a'.repeat(64) },
    { expectedVersion: '2', expectedManifestRevision: '4', sizeBytes: 1, contentType: 'image/png', sha256: 'a'.repeat(64), ownerId: 'attacker' },
  ])('rejects invalid or over-posted upload metadata: %j', input => {
    expect(() => parseReserveListingUpload(input)).toThrow(InvalidListingInputError);
  });
});

describe('parseSetListingMedia', () => {
  const first = '7df97579-1779-4422-94ed-514b78ee238b';
  const second = '9403c2fd-95b4-47f0-9e4b-28f054cc9970';

  it('accepts an ordered list of unique asset UUIDs and manifest preconditions', () => {
    expect(parseSetListingMedia({ expectedVersion: '2', expectedManifestRevision: '4', assetIds: [first, second] }))
      .toEqual({ expectedVersion: '2', expectedManifestRevision: '4', assetIds: [first, second] });
  });

  it('rejects the same UUID repeated with different letter casing', () => {
    expect(() => parseSetListingMedia({ expectedVersion: '2', expectedManifestRevision: '4',
      assetIds: [first, first.toUpperCase()] })).toThrow(InvalidListingInputError);
  });

  it.each([
    { expectedVersion: '2', expectedManifestRevision: '4', assetIds: [first, first] },
    { expectedVersion: '2', expectedManifestRevision: '4', assetIds: ['not-a-uuid'] },
    { expectedVersion: '2', expectedManifestRevision: '4', assetIds: Array.from({ length: 9 }, (_, i) =>
      `${String(i + 1).padStart(8, '0')}-1779-4422-94ed-514b78ee238b`) },
    { expectedVersion: '9223372036854775808', expectedManifestRevision: '4', assetIds: [] },
    { expectedVersion: '2', expectedManifestRevision: '9223372036854775808', assetIds: [] },
    { expectedVersion: '2', expectedManifestRevision: '4', assetIds: [], status: 'APPROVED' },
  ])('rejects invalid or over-posted media manifest input: %j', input => {
    expect(() => parseSetListingMedia(input)).toThrow(InvalidListingInputError);
  });
});

describe('parseOwnListingsCursor', () => {
  it('accepts a canonical cursor with a full precision database timestamp', () => {
    const encoded = Buffer.from(JSON.stringify({ updatedAt: '2026-11-18 10:20:30.123456+00',
      listingId: 'f3e9c02c-8850-42ab-a182-bd59c4c86288' })).toString('base64url');
    expect(parseOwnListingsCursor(encoded)).toEqual({ updatedAt: '2026-11-18 10:20:30.123456+00',
      listingId: 'f3e9c02c-8850-42ab-a182-bd59c4c86288' });
  });

  it.each(['not-base64!', Buffer.from('{}').toString('base64url'),
    Buffer.from(JSON.stringify({ updatedAt: 'bad', listingId: 'not-a-uuid' })).toString('base64url')])(
  'rejects malformed cursors', cursor => {
    expect(() => parseOwnListingsCursor(cursor)).toThrow(InvalidListingInputError);
  });
});
