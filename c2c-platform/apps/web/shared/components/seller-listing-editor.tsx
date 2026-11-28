"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  contentTypeFor,
  canSubmitListingForReview,
  describeUploadState,
  isUploadInProgress,
  parseListingReviewHistory,
  putListingMediaAndRefresh,
  sha256Hex,
  validateUploadFile,
  type ListingUploadSnapshot,
  type ListingReviewHistory,
  type UploadStatus,
} from './seller-listing-editor-contract';

type Listing = {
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
type ListingPage = { items: Listing[]; nextCursor: string | null };
type MediaSnapshot = {
  listingId: string;
  version: string;
  manifestRevision: string;
  items: Array<{ assetId: string; position: number; variants: { thumbnail: { url: string }; detail: { url: string } } }>;
};
type Capability = {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
};

const categories = [
  ['electronics', 'Điện tử'], ['home-goods', 'Đồ gia dụng'], ['books', 'Sách'],
  ['fashion', 'Thời trang'], ['collectibles', 'Đồ sưu tầm'],
] as const;
const conditions = [['new', 'Mới'], ['used-good', 'Đã qua sử dụng, tốt'], ['used-fair', 'Đã qua sử dụng, khá']] as const;

async function readJson<T>(response: Response): Promise<T> {
  const value: unknown = await response.json().catch(() => undefined);
  if (!response.ok || !value || typeof value !== 'object' || Array.isArray(value)) {
    const code = value && typeof value === 'object' && 'code' in value && typeof value.code === 'string'
      ? value.code : 'SERVICE_UNAVAILABLE';
    throw new Error(code);
  }
  return value as T;
}

async function csrfToken(): Promise<string> {
  const response = await fetch('/api/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
  const value = await readJson<{ csrfToken: string }>(response);
  if (!/^[A-Za-z0-9_-]{43}$/.test(value.csrfToken)) throw new Error('SERVICE_UNAVAILABLE');
  return value.csrfToken;
}

function messageFor(error: unknown): string {
  if (!(error instanceof Error)) return 'Không thể hoàn tất thao tác. Hãy thử lại.';
  if (error.message.startsWith('Ảnh phải') || error.message.startsWith('Chỉ nhận ảnh')) return error.message;
  if (error.message === 'CONFLICT') return 'Dữ liệu đã thay đổi ở nơi khác. Đã tải lại trạng thái mới nhất; hãy kiểm tra rồi thử lại.';
  if (error.message === 'UNAUTHORIZED') return 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.';
  if (error.message === 'FORBIDDEN') return 'Tài khoản chưa đủ điều kiện thực hiện thao tác này.';
  if (error.message === 'NOT_FOUND') return 'Không tìm thấy tin đăng hoặc bạn không có quyền truy cập.';
  if (error.message === 'BAD_REQUEST') return 'Thông tin gửi lên chưa hợp lệ. Hãy kiểm tra lại các trường.';
  return 'Dịch vụ hiện chưa phản hồi. Dữ liệu chưa được xác nhận; hãy tải lại trạng thái trước khi thử lại.';
}

export function SellerListingEditor() {
  const [listings, setListings] = useState<Listing[]>([]);
  const [listing, setListing] = useState<Listing | null>(null);
  const [uploads, setUploads] = useState<ListingUploadSnapshot | null>(null);
  const [media, setMedia] = useState<MediaSnapshot | null>(null);
  const [reviewHistory, setReviewHistory] = useState<ListingReviewHistory | null>(null);
  const [reviewHistoryUnavailable, setReviewHistoryUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [categoryCode, setCategoryCode] = useState<string>('electronics');
  const [conditionCode, setConditionCode] = useState<string>('new');
  const commandKeys = useRef(new Map<string, string>());

  const commandKey = (scope: string, payload: unknown) => {
    const fingerprint = `${scope}:${JSON.stringify(payload)}`;
    let key = commandKeys.current.get(fingerprint);
    if (!key) {
      key = crypto.randomUUID();
      commandKeys.current.set(fingerprint, key);
    }
    return { key, complete: () => commandKeys.current.delete(fingerprint) };
  };
  const commandHeaders = (csrf: string, key: string): HeadersInit => ({
    'Content-Type': 'application/json', 'x-csrf-token': csrf, 'idempotency-key': key,
  });

  const selectedIds = useMemo(() => media?.items.map(item => item.assetId) ?? [], [media]);
  const canCreate = title.trim().length >= 5 && title.trim().length <= 120 &&
    description.trim().length >= 20 && description.trim().length <= 5000;
  const editable = !listing || ['DRAFT', 'REJECTED'].includes(listing.status);
  const refreshListings = useCallback(async () => {
    const page = await readJson<ListingPage>(await fetch('/api/seller/listings?limit=50', {
      cache: 'no-store', credentials: 'same-origin',
    }));
    setListings(page.items);
    return page.items;
  }, []);

  const refreshListing = useCallback(async (target: Listing): Promise<ListingUploadSnapshot> => {
    const [statusResult, mediaResult, historyResult] = await Promise.allSettled([
      fetch(`/api/seller/listings/${target.listingId}/uploads`, { cache: 'no-store', credentials: 'same-origin' })
        .then(response => readJson<ListingUploadSnapshot>(response)),
      fetch(`/api/seller/listings/${target.listingId}/media`, { cache: 'no-store', credentials: 'same-origin' })
        .then(response => readJson<MediaSnapshot>(response)),
      fetch(`/api/seller/listings/${target.listingId}/review-history`, { cache: 'no-store', credentials: 'same-origin' })
        .then(response => readJson<unknown>(response)),
    ]);
    if (statusResult.status === 'rejected') throw statusResult.reason;
    if (mediaResult.status === 'rejected') throw mediaResult.reason;
    const history = historyResult.status === 'fulfilled'
      ? parseListingReviewHistory(historyResult.value, target.listingId) : null;
    setListing(target);
    setUploads(statusResult.value);
    setMedia(mediaResult.value);
    setReviewHistory(history);
    setReviewHistoryUnavailable(historyResult.status === 'rejected' || history === null);
    setTitle(target.title);
    setDescription(target.description);
    setCategoryCode(target.categoryCode);
    setConditionCode(target.conditionCode);
    return statusResult.value;
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      await Promise.resolve();
      const rows = await refreshListings();
      if (active && rows.length) await refreshListing(rows[0]);
    })().catch(error => { if (active) setNotice(messageFor(error)); });
    return () => { active = false; };
  }, [refreshListings, refreshListing]);

  const activeUpload = uploads?.uploads.some(row => isUploadInProgress(row.state)) ?? false;
  const activeListingId = listing?.listingId;
  useEffect(() => {
    if (!activeListingId || !activeUpload) return;
    let active = true;
    const timer = window.setInterval(() => {
      void fetch(`/api/seller/listings/${activeListingId}/uploads`, {
        cache: 'no-store', credentials: 'same-origin',
      }).then(response => readJson<ListingUploadSnapshot>(response)).then(snapshot => {
        if (active) setUploads(snapshot);
      }).catch(() => {
        // Keep the last server-confirmed state visible; the explicit refresh button remains available.
      });
    }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [activeListingId, activeUpload]);

  const reload = async (target = listing): Promise<ListingUploadSnapshot | null> => {
    if (!target) {
      const rows = await refreshListings();
      if (rows.length) return refreshListing(rows[0]);
      return null;
    }
    const rows = await refreshListings();
    const current = rows.find(row => row.listingId === target.listingId) ?? target;
    return refreshListing(current);
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setNotice('');
    try { await action(); }
    catch (error) {
      setNotice(messageFor(error));
      if (error instanceof Error && error.message === 'CONFLICT') {
        try { await reload(); } catch { /* Keep the conflict message; refresh can be retried explicitly. */ }
      }
    } finally { setBusy(false); }
  };

  const createDraft = () => run(async () => {
    const csrf = await csrfToken();
    const body = { title, description, categoryCode, conditionCode };
    const command = commandKey('listing.create', body);
    const created = await readJson<{ listingId: string; status: 'DRAFT'; version: string }>(await fetch('/api/seller/listings', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
      body: JSON.stringify(body),
    }));
    command.complete();
    const rows = await refreshListings();
    const fresh = rows.find(row => row.listingId === created.listingId);
    if (!fresh) throw new Error('SERVICE_UNAVAILABLE');
    await refreshListing(fresh);
    setNotice('Đã tạo bản nháp. Bạn có thể tiếp tục chỉnh sửa và thêm ảnh.');
  });

  const saveDraft = () => run(async () => {
    if (!listing || !uploads) return;
    const csrf = await csrfToken();
    const body = { expectedVersion: listing.version, expectedManifestRevision: uploads.manifestRevision,
      title, description, categoryCode, conditionCode };
    const command = commandKey(`listing.edit:${listing.listingId}`, body);
    await readJson(await fetch(`/api/seller/listings/${listing.listingId}`, {
      method: 'PATCH', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
      body: JSON.stringify(body),
    }));
    command.complete();
    await reload(listing);
    setNotice('Bản nháp đã lưu. Nội dung mới vẫn cần được gửi qua quy trình duyệt ở bước kế tiếp.');
  });

  const uploadFile = (file: File | undefined) => run(async () => {
    if (!listing || !uploads || !file) return;
    if (selectedIds.length >= 8) throw new Error('BAD_REQUEST');
    const fileError = validateUploadFile(file);
    if (fileError) throw new Error(fileError);
    const contentType = contentTypeFor(file);
    if (!contentType) throw new Error('BAD_REQUEST');
    const sha256 = await sha256Hex(file);
    const body = { expectedVersion: uploads.version, expectedManifestRevision: uploads.manifestRevision,
      sizeBytes: file.size, contentType, sha256 };
    const csrf = await csrfToken();
    const command = commandKey(`listing.upload:${listing.listingId}`, body);
    const reserved = await readJson<{ intentId: string; expiresAt: string; capability: Capability | null }>(
      await fetch(`/api/seller/listings/${listing.listingId}/uploads`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
        body: JSON.stringify(body),
      }));
    if (!reserved.capability) throw new Error('CONFLICT');
    await putListingMediaAndRefresh(
      () => fetch(reserved.capability!.url, { method: reserved.capability!.method,
        headers: reserved.capability!.headers, body: file, cache: 'no-store', credentials: 'omit',
        referrerPolicy: 'no-referrer', mode: 'cors' }),
      async () => {
        const snapshot = await reload(listing);
        if (!snapshot) throw new Error('SERVICE_UNAVAILABLE');
        return snapshot;
      },
      reserved.intentId,
    );
    command.complete();
    setNotice('Tải bytes đã hoàn tất. Đang chờ trạng thái xác minh và xử lý do máy chủ quyết định; trình duyệt không tự đánh dấu ảnh sẵn sàng.');
  });

  const setSelection = (assetIds: string[]) => run(async () => {
    if (!listing || !uploads) return;
    const readyIds = new Set(uploads.uploads.filter(row => row.state === 'READY' && row.assetId).map(row => row.assetId!));
    if (assetIds.length > 8 || assetIds.some(id => !readyIds.has(id))) throw new Error('BAD_REQUEST');
    const csrf = await csrfToken();
    const body = { expectedVersion: uploads.version, expectedManifestRevision: uploads.manifestRevision, assetIds };
    const command = commandKey(`listing.media:${listing.listingId}`, body);
    await readJson(await fetch(`/api/seller/listings/${listing.listingId}/media`, {
      method: 'PUT', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
      body: JSON.stringify(body),
    }));
    command.complete();
    await reload(listing);
    setNotice('Danh sách ảnh đã được lưu theo revision mới nhất.');
  });

  const cancelUpload = (intentId: string) => run(async () => {
    if (!listing) return;
    const csrf = await csrfToken();
    const body = { listingId: listing.listingId, intentId };
    const command = commandKey('listing.upload.cancel', body);
    await readJson(await fetch(`/api/seller/listings/${listing.listingId}/uploads/${intentId}`, {
      method: 'DELETE', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
    }));
    command.complete();
    await reload(listing);
    setNotice('Lượt tải đã được hủy. Capability đã cấp có thể còn hiệu lực đến giờ hết hạn; ảnh tải lên muộn sẽ không được nhận.');
  });

  const pollStatus = () => run(async () => {
    if (!listing) return;
    await reload(listing);
    setNotice('Trạng thái được tải lại từ máy chủ.');
  });

  const submitForReview = () => run(async () => {
    if (!listing || !uploads || !canSubmitListingForReview(listing.status, listing.version,
      uploads.version, selectedIds, uploads.uploads)) throw new Error('CONFLICT');
    const body = { expectedVersion: listing.version, expectedManifestRevision: uploads.manifestRevision };
    const command = commandKey(`listing.submit:${listing.listingId}`, body);
    const csrf = await csrfToken();
    const result = await readJson<{ listingId: string; status: 'PENDING_REVIEW'; version: string;
      currentContentVersion: string }>(await fetch(`/api/seller/listings/${listing.listingId}/submit`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: commandHeaders(csrf, command.key),
      body: JSON.stringify(body),
    }));
    if (result.listingId !== listing.listingId || result.status !== 'PENDING_REVIEW') throw new Error('SERVICE_UNAVAILABLE');
    command.complete();
    const submitted = { ...listing, status: result.status, version: result.version,
      currentContentVersion: result.currentContentVersion };
    setListing(submitted);
    setListings(current => current.map(row => row.listingId === submitted.listingId ? submitted : row));
    setNotice(`Đã gửi phiên bản nội dung ${result.currentContentVersion} đi duyệt. Tin chưa được công khai; hãy chờ kết quả kiểm duyệt.`);
  });

  const selectedUploadStates = uploads?.uploads.filter(row => row.assetId && selectedIds.includes(row.assetId)) ?? [];
  const inProgress = uploads?.uploads.some(row => isUploadInProgress(row.state)) ?? false;
  const canSubmit = Boolean(listing && uploads && canSubmitListingForReview(listing.status,
    listing.version, uploads.version, selectedIds, uploads.uploads) &&
    title === listing.title && description === listing.description && categoryCode === listing.categoryCode &&
    conditionCode === listing.conditionCode);

  return (
    <section className="space-y-8" aria-labelledby="seller-editor-title">
      <header>
        <p className="theme-eyebrow w-fit">Khu vực người bán · bản thử nghiệm</p>
        <h1 id="seller-editor-title" className="mt-4 text-3xl font-semibold theme-heading">Bản nháp và ảnh sản phẩm</h1>
        <p className="mt-2 max-w-3xl text-sm leading-7 theme-muted">Tạo và chỉnh sửa bản nháp, tải ảnh lên vùng cách ly, gửi phiên bản đã hoàn thiện đi duyệt và theo dõi kết quả do máy chủ xác nhận. Gửi duyệt chưa làm tin được công khai.</p>
      </header>

      {notice ? <p role="status" className="theme-callout rounded-xl p-4 text-sm">{notice}</p> : null}

      <section className="theme-card space-y-4 rounded-2xl p-5" aria-labelledby="draft-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="draft-heading" className="text-xl font-semibold theme-heading">Tin của tôi</h2>
          <button type="button" disabled={busy} onClick={() => void reload()} className="theme-button-secondary rounded-full px-4 py-2 text-sm disabled:opacity-60">Tải lại</button>
        </div>
        {listings.length ? <label className="block text-sm">
          <span className="mb-1 block theme-muted">Chọn bản nháp</span>
          <select value={listing?.listingId ?? ''} disabled={busy} onChange={event => {
            const selected = listings.find(row => row.listingId === event.target.value);
            if (selected) void run(async () => { await refreshListing(selected); });
          }} className="w-full rounded-lg border px-3 py-2">
            {listings.map(row => <option key={row.listingId} value={row.listingId}>{row.title || 'Chưa đặt tiêu đề'} · {row.status}</option>)}
          </select>
        </label> : <p className="text-sm theme-muted">Chưa có bản nháp. Tạo bản đầu tiên bên dưới.</p>}
      </section>

      <section className="theme-card space-y-4 rounded-2xl p-5" aria-labelledby="content-heading">
        <h2 id="content-heading" className="text-xl font-semibold theme-heading">{listing ? 'Nội dung bản nháp' : 'Tạo bản nháp'}</h2>
        <label className="block text-sm"><span className="mb-1 block theme-muted">Tiêu đề</span>
          <input value={title} disabled={busy || !editable} onChange={event => setTitle(event.target.value)} minLength={5} maxLength={120} className="w-full rounded-lg border px-3 py-2 disabled:opacity-60" /></label>
        <label className="block text-sm"><span className="mb-1 block theme-muted">Mô tả</span>
          <textarea value={description} disabled={busy || !editable} onChange={event => setDescription(event.target.value)} minLength={20} maxLength={5000} rows={5} className="w-full rounded-lg border px-3 py-2 disabled:opacity-60" /></label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm"><span className="mb-1 block theme-muted">Danh mục</span>
            <select value={categoryCode} disabled={busy || !editable} onChange={event => setCategoryCode(event.target.value)} className="w-full rounded-lg border px-3 py-2 disabled:opacity-60">
              {categories.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select></label>
          <label className="block text-sm"><span className="mb-1 block theme-muted">Tình trạng</span>
            <select value={conditionCode} disabled={busy || !editable} onChange={event => setConditionCode(event.target.value)} className="w-full rounded-lg border px-3 py-2 disabled:opacity-60">
              {conditions.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select></label>
        </div>
        {listing ? <div className="flex flex-wrap items-center gap-3">
          <button type="button" disabled={busy || !editable || !canCreate} onClick={() => void saveDraft()} className="theme-button-primary rounded-full px-5 py-2.5 text-sm font-semibold disabled:opacity-60">Lưu bản nháp</button>
          <span className="text-xs theme-muted">Trạng thái: {listing.status} · phiên bản {listing.version}</span>
          {!['DRAFT', 'REJECTED'].includes(listing.status) ? <span className="text-xs theme-muted">Bản này chỉ xem được; nội dung đã khóa.</span> : null}
          {['DRAFT', 'REJECTED'].includes(listing.status) ? <button type="button" disabled={busy || !canSubmit}
            onClick={() => void submitForReview()} className="theme-button-secondary rounded-full px-5 py-2.5 text-sm font-semibold disabled:opacity-50">
            Gửi phiên bản này đi duyệt
          </button> : null}
        </div> : <button type="button" disabled={busy || !canCreate} onClick={() => void createDraft()} className="theme-button-primary rounded-full px-5 py-2.5 text-sm font-semibold disabled:opacity-60">Tạo bản nháp</button>}
      </section>

      {listing && ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PUBLISHED', 'SUSPENDED', 'ARCHIVED'].includes(listing.status)
        ? <section className="theme-callout rounded-2xl p-5" aria-live="polite">
          <h2 className="font-semibold theme-heading">Trạng thái kiểm duyệt</h2>
          <p className="mt-2 text-sm theme-muted">Phiên bản nội dung {listing.currentContentVersion} · {listing.status === 'PENDING_REVIEW'
            ? 'Đang chờ người kiểm duyệt.' : listing.status === 'APPROVED' ? 'Đã được duyệt nội dung; chưa đồng nghĩa tin đã công khai.'
              : listing.status === 'REJECTED' ? 'Bị từ chối. Hãy xem lý do trong lịch sử kiểm duyệt trước khi tạo phiên bản chỉnh sửa.'
                : listing.status === 'PUBLISHED' ? 'Đang được công khai theo trạng thái máy chủ.'
                  : listing.status === 'SUSPENDED' ? 'Đã bị tạm ẩn theo quyết định máy chủ.' : 'Đã lưu vào lịch sử.'}</p>
        </section> : null}

      {listing ? <section className="theme-card space-y-3 rounded-2xl p-5" aria-labelledby="review-history-heading">
        <h2 id="review-history-heading" className="text-lg font-semibold theme-heading">Lịch sử kiểm duyệt · 50 quyết định gần nhất</h2>
        {reviewHistoryUnavailable ? <p role="status" className="text-sm theme-muted">Chưa tải được lịch sử kiểm duyệt. Hãy tải lại để xem kết quả và lý do do người kiểm duyệt cung cấp.</p>
          : reviewHistory?.items.length ? <ol className="space-y-3">
            {reviewHistory.items.map(item => <li key={`${item.listingVersion}-${item.decidedAt}`} className="rounded-xl border border-theme-line p-4">
              <p className="text-sm font-semibold theme-heading">Phiên bản {item.listingVersion} · {item.decision === 'APPROVED' ? 'Đã duyệt' : 'Bị từ chối'}</p>
              <p className="mt-1 text-xs theme-muted">{new Date(item.decidedAt).toLocaleString('vi-VN')}</p>
              <p className="mt-2 whitespace-pre-wrap text-sm theme-muted">{item.reason}</p>
            </li>)}
          </ol> : <p className="text-sm theme-muted">Chưa có quyết định kiểm duyệt.</p>}
      </section> : null}

      {listing ? <section className="theme-card space-y-5 rounded-2xl p-5" aria-labelledby="media-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h2 id="media-heading" className="text-xl font-semibold theme-heading">Ảnh sản phẩm</h2>
            <p className="mt-1 text-sm theme-muted">Tối đa 8 ảnh, mỗi ảnh tối đa 8 MiB. Chỉ ảnh READY do máy chủ xác nhận mới được đưa vào danh sách của tin.</p></div>
          <button type="button" disabled={busy || !listing} onClick={() => void pollStatus()} className="theme-button-secondary rounded-full px-4 py-2 text-sm disabled:opacity-60">Kiểm tra trạng thái</button>
        </div>
        {['DRAFT', 'REJECTED'].includes(listing.status) ? <label className="block rounded-xl border border-dashed border-theme-line p-5 text-sm">
          <span className="mb-2 block font-medium theme-heading">Chọn ảnh JPEG, PNG hoặc WebP</span>
          <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy || selectedIds.length >= 8}
            onChange={event => { void uploadFile(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
          <span className="mt-2 block text-xs theme-muted">Tải ảnh trực tiếp cần bucket S3 được cấu hình CORS cho website. Nếu bước này chưa được provision, yêu cầu có thể bị trình duyệt chặn; trạng thái ảnh vẫn chỉ đổi khi máy chủ xác nhận.</span>
        </label> : <p className="rounded-xl bg-theme-bg p-4 text-sm theme-muted">Tin đã khóa chỉnh sửa; không thể thay đổi ảnh ở trạng thái hiện tại.</p>}

        {inProgress ? <p role="status" className="text-sm theme-muted">Có ảnh đang được xác minh hoặc xử lý. Hãy kiểm tra lại trạng thái; tải bytes thành công chưa đồng nghĩa ảnh đã sẵn sàng.</p> : null}
        {media?.items.length ? <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Ảnh đang gắn với tin">
          {media.items.map((item, index) => <li key={item.assetId} className="theme-surface-strong rounded-xl p-3">
            {/* Signed thumbnail URL is short-lived and returned only by the owner-scoped no-store endpoint. */}
            {/* S3 URLs are short-lived owner-scoped capabilities; keep the browser fetching them directly. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={item.variants.thumbnail.url} alt={`Ảnh sản phẩm ${index + 1}`} referrerPolicy="no-referrer" className="h-40 w-full rounded-lg object-cover" />
            <p className="mt-2 text-sm theme-muted">Vị trí {index + 1}</p>
            <div className="mt-2 flex gap-2">
              <button type="button" disabled={busy || index === 0} onClick={() => void setSelection([...selectedIds.slice(0, index - 1), selectedIds[index], selectedIds[index - 1], ...selectedIds.slice(index + 1)])} className="theme-button-secondary rounded-lg px-3 py-1 text-sm disabled:opacity-40" aria-label={`Chuyển ảnh ${index + 1} lên`}>↑</button>
              <button type="button" disabled={busy || index === selectedIds.length - 1} onClick={() => void setSelection([...selectedIds.slice(0, index), selectedIds[index + 1], selectedIds[index], ...selectedIds.slice(index + 2)])} className="theme-button-secondary rounded-lg px-3 py-1 text-sm disabled:opacity-40" aria-label={`Chuyển ảnh ${index + 1} xuống`}>↓</button>
              <button type="button" disabled={busy} onClick={() => void setSelection(selectedIds.filter(id => id !== item.assetId))} className="theme-button-secondary rounded-lg px-3 py-1 text-sm">Gỡ ảnh</button>
            </div>
          </li>)}
        </ol> : <p className="text-sm theme-muted">Chưa có ảnh READY được gắn với bản nháp.</p>}

        <div className="space-y-2">
          <h3 className="font-semibold theme-heading">Trạng thái tải ảnh</h3>
          {uploads?.uploads.length ? <ul className="space-y-2">
            {uploads.uploads.map((upload: UploadStatus) => <li key={upload.intentId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-theme-line p-3 text-sm">
              <span>{describeUploadState(upload.state)} · hết hạn {new Date(upload.expiresAt).toLocaleString('vi-VN')}</span>
              {upload.state === 'READY' && upload.assetId && upload.position === null && ['DRAFT', 'REJECTED'].includes(listing.status) && !selectedIds.includes(upload.assetId)
                ? <button type="button" disabled={busy || selectedIds.length >= 8} onClick={() => void setSelection([...selectedIds, upload.assetId!])} className="theme-button-secondary rounded-full px-3 py-1 text-xs disabled:opacity-50">Thêm vào tin</button>
                : upload.position !== null ? <span className="theme-muted">Đang dùng ở vị trí {upload.position + 1}</span>
                  : ['UPLOAD_PENDING', 'VERIFYING_UPLOAD'].includes(upload.state) && ['DRAFT', 'REJECTED'].includes(listing.status)
                    ? <button type="button" disabled={busy} onClick={() => void cancelUpload(upload.intentId)} className="theme-button-secondary rounded-full px-3 py-1 text-xs disabled:opacity-50">Hủy lượt tải</button>
                    : null}
            </li>)}
          </ul> : <p className="text-sm theme-muted">Chưa có lượt tải ảnh.</p>}
        </div>
        {selectedUploadStates.some(row => row.state !== 'READY') ? <p className="text-sm text-amber-700">Một ảnh trong danh sách không còn ở trạng thái READY. Hãy tải lại và xử lý conflict trước khi tiếp tục.</p> : null}
      </section> : null}
    </section>
  );
}
