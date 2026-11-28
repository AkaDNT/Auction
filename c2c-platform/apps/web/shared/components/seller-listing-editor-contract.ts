export const MAX_LISTING_IMAGE_BYTES = 8 * 1024 * 1024;
export type UploadState = 'UPLOAD_PENDING' | 'VERIFYING_UPLOAD' | 'PROCESSING' | 'READY' | 'FAILED' | 'EXPIRED' | 'CANCELLED';
export type UploadStatus = { intentId: string; state: UploadState; expiresAt: string; assetId: string | null; position: number | null };
export type ListingUploadSnapshot = { listingId: string; version: string; manifestRevision: string; uploads: UploadStatus[] };
export type ListingReviewHistory = { listingId: string; items: Array<{
  listingVersion: string; decision: 'APPROVED' | 'REJECTED'; reason: string; decidedAt: string;
}> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseListingReviewHistory(value: unknown, listingId: string): ListingReviewHistory | null {
  if (!UUID.test(listingId) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== 2 || result.listingId !== listingId ||
      !Array.isArray(result.items) || result.items.length > 50) return null;
  const items: ListingReviewHistory['items'] = [];
  for (const value of result.items) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (Object.keys(item).length !== 4 || typeof item.listingVersion !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(item.listingVersion) ||
        (item.decision !== 'APPROVED' && item.decision !== 'REJECTED') || typeof item.reason !== 'string' ||
        [...item.reason.trim()].length < 10 || [...item.reason.trim()].length > 1000 ||
        typeof item.decidedAt !== 'string' || !Number.isFinite(Date.parse(item.decidedAt))) return null;
    items.push({ listingVersion: item.listingVersion, decision: item.decision, reason: item.reason,
      decidedAt: item.decidedAt });
  }
  return { listingId, items };
}
export type UploadPutResult = Pick<Response, 'ok' | 'status'>;

export function canSubmitListingForReview(
  status: string,
  listingVersion: string,
  manifestVersion: string,
  selectedAssetIds: readonly string[],
  uploads: readonly UploadStatus[],
): boolean {
  if (!['DRAFT', 'REJECTED'].includes(status) || listingVersion !== manifestVersion ||
      selectedAssetIds.length < 1 || selectedAssetIds.length > 8 ||
      uploads.some(upload => isUploadInProgress(upload.state))) return false;
  const readyAssets = new Set(uploads.filter(upload => upload.state === 'READY' && upload.assetId)
    .map(upload => upload.assetId!));
  return selectedAssetIds.every(assetId => readyAssets.has(assetId));
}

export async function putListingMediaAndRefresh(
  put: () => Promise<UploadPutResult>,
  refresh: () => Promise<ListingUploadSnapshot>,
  intentId: string,
): Promise<void> {
  const result = await put();
  if (!result.ok && result.status !== 412) throw new Error('SERVICE_UNAVAILABLE');
  const snapshot = await refresh();
  if (!snapshot.uploads.some(upload => upload.intentId === intentId)) {
    throw new Error('SERVICE_UNAVAILABLE');
  }
}

export function isUploadInProgress(state: UploadState): boolean {
  return state === 'UPLOAD_PENDING' || state === 'VERIFYING_UPLOAD' || state === 'PROCESSING';
}
export function describeUploadState(state: UploadState): string {
  switch (state) {
    case 'UPLOAD_PENDING': return 'Đang chờ tải ảnh lên';
    case 'VERIFYING_UPLOAD': return 'Đang xác minh ảnh đã tải lên';
    case 'PROCESSING': return 'Máy chủ đang xử lý ảnh';
    case 'READY': return 'Ảnh đã sẵn sàng';
    case 'FAILED': return 'Ảnh không xử lý được; hãy thử tải lại';
    case 'EXPIRED': return 'Lượt tải ảnh đã hết hạn';
    case 'CANCELLED': return 'Lượt tải ảnh đã bị hủy';
  }
}
export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export function contentTypeFor(file: File): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  return ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)
    ? file.type as 'image/jpeg' | 'image/png' | 'image/webp'
    : null;
}
export function validateUploadFile(file: File): string | null {
  if (!contentTypeFor(file)) return 'Chỉ nhận ảnh JPEG, PNG hoặc WebP.';
  if (file.size < 1 || file.size > MAX_LISTING_IMAGE_BYTES) return 'Ảnh phải có dung lượng từ 1 byte đến 8 MiB.';
  return null;
}
