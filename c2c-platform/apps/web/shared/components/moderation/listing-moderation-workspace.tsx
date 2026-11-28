"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { resolveAuthPanelState, type AuthPanelState } from '../auth/auth-panel-state';
import { resolveListingModerationAccess } from './listing-moderation-access';

type QueueItem = {
  listingId: string; version: string; submittedAt: string; title: string;
  categoryCode: string; conditionCode: string;
};
type QueuePage = { items: QueueItem[]; nextCursor: string | null };
type Preview = {
  listingId: string; listingVersion: string; manifestRevision: string; submittedAt: string;
  title: string; description: string; categoryCode: string; conditionCode: string;
  images: Array<{ assetId: string; position: number; thumbnail: { url: string; expiresAt: string };
    detail: { url: string; expiresAt: string } }>;
};
type ReviewResult = { listingId: string; listingVersion: string; decision: 'APPROVED' | 'REJECTED';
  status: 'APPROVED' | 'REJECTED'; version: string };

function isQueuePage(value: unknown): value is QueuePage {
  if (!value || typeof value !== 'object' || !('items' in value) || !Array.isArray(value.items) ||
      !('nextCursor' in value) || !(value.nextCursor === null || typeof value.nextCursor === 'string')) return false;
  return value.items.every(item => item && typeof item === 'object' &&
    typeof item.listingId === 'string' && typeof item.version === 'string' &&
    typeof item.submittedAt === 'string' && typeof item.title === 'string' &&
    typeof item.categoryCode === 'string' && typeof item.conditionCode === 'string');
}

function isPreview(value: unknown, listingId: string, version: string): value is Preview {
  return Boolean(value && typeof value === 'object' && 'listingId' in value && value.listingId === listingId &&
    'listingVersion' in value && value.listingVersion === version && 'images' in value && Array.isArray(value.images) &&
    value.images.every(image => image && typeof image === 'object' && 'thumbnail' in image &&
      'detail' in image && typeof image.thumbnail === 'object' && image.thumbnail !== null &&
      'detail' in image && typeof image.detail === 'object' && image.detail !== null &&
      'url' in image.thumbnail && typeof image.thumbnail.url === 'string' &&
      'url' in image.detail && typeof image.detail.url === 'string'));
}

function isReviewResult(value: unknown): value is ReviewResult {
  return Boolean(value && typeof value === 'object' && 'listingId' in value && typeof value.listingId === 'string' &&
    'listingVersion' in value && typeof value.listingVersion === 'string' &&
    'decision' in value && (value.decision === 'APPROVED' || value.decision === 'REJECTED') &&
    'status' in value && value.status === value.decision && 'version' in value && typeof value.version === 'string');
}

export function ListingModerationWorkspace() {
  const [session, setSession] = useState<AuthPanelState>({ kind: 'loading' });
  const [items, setItems] = useState<QueueItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<Preview | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const unresolvedCommand = useRef<{ key: string; fingerprint: string } | null>(null);
  const access = resolveListingModerationAccess(session);

  const requestSession = useCallback(async (): Promise<AuthPanelState> => {
    try {
      const response = await fetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin' });
      const value = response.status === 200 ? await response.json() : undefined;
      return resolveAuthPanelState(response.status, value);
    } catch { return resolveAuthPanelState(503); }
  }, []);

  const loadSession = useCallback(async () => { setSession(await requestSession()); }, [requestSession]);

  const loadQueue = useCallback(async (cursor?: string) => {
    setBusy(true);
    try {
      const params = new URLSearchParams({ limit: '20' });
      if (cursor) params.set('cursor', cursor);
      const response = await fetch(`/api/moderation/listings?${params}`, {
        cache: 'no-store', credentials: 'same-origin',
      });
      if (response.status !== 200) {
        if (response.status === 401 || response.status === 403) await loadSession();
        setMessage(response.status === 401 || response.status === 403
          ? 'Phiên chưa đủ quyền hoặc đã hết hạn. Xác minh lại bằng MFA ở phần phiên, sau đó tải lại hàng đợi.'
          : 'Chưa tải được hàng đợi. Hãy thử lại.');
        return;
      }
      const result: unknown = await response.json();
      if (!isQueuePage(result)) throw new Error('Queue response did not match its contract.');
      setItems(current => cursor ? [...current, ...result.items] : result.items);
      setNextCursor(result.nextCursor);
      setMessage('');
    } catch { setMessage('Phản hồi hàng đợi không hợp lệ hoặc dịch vụ chưa sẵn sàng.'); }
    finally { setBusy(false); }
  }, [loadSession]);

  useEffect(() => {
    let active = true;
    void requestSession().then(nextSession => {
      if (!active) return;
      setSession(nextSession);
      if (resolveListingModerationAccess(nextSession) === 'ready') void loadQueue();
    });
    return () => { active = false; };
  }, [requestSession, loadQueue]);

  const openPreview = async (item: QueueItem) => {
    setBusy(true);
    setSelected(null);
    setReason('');
    try {
      const query = new URLSearchParams({ version: item.version });
      const response = await fetch(`/api/moderation/listings/${item.listingId}/preview?${query}`, {
        cache: 'no-store', credentials: 'same-origin',
      });
      if (response.status !== 200) {
        if (response.status === 401 || response.status === 403) await loadSession();
        setMessage(response.status === 409 || response.status === 404
          ? 'Phiên bản đã thay đổi hoặc không còn trong hàng đợi. Tải lại trước khi chọn tiếp.'
          : 'Không thể mở bản xem riêng tư.');
        if (response.status === 409 || response.status === 404) await loadQueue();
        return;
      }
      const value: unknown = await response.json();
      if (!isPreview(value, item.listingId, item.version)) throw new Error('Preview response did not match its contract.');
      setSelected(value);
      setMessage('');
    } catch { setMessage('Bản xem trước không hợp lệ hoặc ảnh chưa sẵn sàng.'); }
    finally { setBusy(false); }
  };

  const decide = async (decision: 'APPROVED' | 'REJECTED') => {
    if (!selected || [...reason.trim()].length < 10 || [...reason.trim()].length > 1000) {
      setMessage('Nhập lý do từ 10 đến 1.000 ký tự sau khi bỏ khoảng trắng đầu/cuối.');
      return;
    }
    setBusy(true);
    const command = { testData: true, listingVersion: selected.listingVersion, decision, reason };
    const fingerprint = JSON.stringify(command);
    if (!unresolvedCommand.current || unresolvedCommand.current.fingerprint !== fingerprint) {
      unresolvedCommand.current = { key: crypto.randomUUID(), fingerprint };
    }
    try {
      const csrfResponse = await fetch('/api/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
      const csrfBody: unknown = csrfResponse.ok ? await csrfResponse.json() : undefined;
      if (!csrfBody || typeof csrfBody !== 'object' || !('csrfToken' in csrfBody) || typeof csrfBody.csrfToken !== 'string') {
        throw new Error('Unable to load CSRF token.');
      }
      const response = await fetch(`/api/moderation/listings/${selected.listingId}/review`, {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrfBody.csrfToken,
          'Idempotency-Key': unresolvedCommand.current.key },
        body: JSON.stringify(command),
      });
      const result: unknown = response.status === 200 ? await response.json() : undefined;
      if (response.status === 409) {
        unresolvedCommand.current = null;
        setSelected(null);
        await loadQueue();
        setMessage('Phiên bản đã được thay đổi hoặc xử lý. Hàng đợi đã tải lại; hãy mở lại tin trước quyết định tiếp theo.');
        return;
      }
      if (response.status === 401 || response.status === 403) {
        unresolvedCommand.current = null;
        await loadSession();
        setMessage('Phiên đặc quyền hết hạn hoặc không còn quyền. Hãy xác minh lại bằng MFA rồi tự mở lại tin; quyết định chưa được gửi lại tự động.');
        return;
      }
      if (response.status !== 200 || !isReviewResult(result)) {
        setMessage('Chưa xác định được kết quả. Có thể thử lại đúng nội dung này; hệ thống sẽ dùng cùng idempotency key.');
        return;
      }
      unresolvedCommand.current = null;
      setSelected(null);
      setReason('');
      setItems(current => current.filter(item => item.listingId !== result.listingId));
      setMessage(`Đã ghi nhận ${result.status === 'APPROVED' ? 'duyệt' : 'từ chối'} cho phiên bản ${result.listingVersion}. Duyệt không tự xuất bản tin.`);
    } catch {
      setMessage('Chưa xác định được kết quả. Tải lại hoặc thử lại cùng nội dung; không tạo quyết định mới.');
    } finally { setBusy(false); }
  };

  if (access === 'loading') return <p role="status">Đang kiểm tra quyền kiểm duyệt…</p>;
  if (access === 'anonymous') return <p role="status">Đăng nhập để tiếp tục. Quyền truy cập vẫn được kiểm tra tại API.</p>;
  if (access === 'unavailable') return <p role="status">Không kiểm tra được phiên. Hãy thử tải lại.</p>;
  if (access === 'step_up_required') return <p role="status">Tài khoản có quyền kiểm duyệt nhưng phiên chưa đặc quyền. Dùng nút xác minh MFA ở trên, sau đó tải lại trang này.</p>;
  if (access === 'forbidden') return <p role="status">Tài khoản hiện không có quyền xem hàng đợi kiểm duyệt.</p>;

  return (
    <section className="space-y-6" aria-label="Hàng đợi kiểm duyệt tin đăng">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-semibold">Kiểm duyệt tin đăng</h1>
          <p className="text-sm theme-muted">Đang xem đúng phiên bản đã gửi; duyệt nội dung không tự xuất bản tin.</p></div>
        <button type="button" disabled={busy} onClick={() => void loadQueue()}
          className="theme-button-secondary rounded-full px-4 py-2">Tải lại hàng đợi</button>
      </header>
      {message ? <p role="status" className="theme-callout rounded-xl p-3">{message}</p> : null}
      <div className="grid gap-6 lg:grid-cols-[minmax(16rem,0.8fr)_minmax(0,1.2fr)]">
        <nav aria-label="Tin đang chờ" className="space-y-2">
          {items.length === 0 ? <p className="theme-muted">Không có tin đang chờ.</p> : null}
          {items.map(item => <button key={item.listingId} type="button" disabled={busy}
            onClick={() => void openPreview(item)} className="theme-card block w-full rounded-xl p-4 text-left">
            <span className="block font-semibold">{item.title}</span>
            <span className="block text-sm theme-muted">{item.categoryCode} · {item.conditionCode}</span>
            <span className="block text-xs theme-muted">Phiên bản {item.version} · {new Date(item.submittedAt).toLocaleString('vi-VN')}</span>
          </button>)}
          {nextCursor ? <button type="button" disabled={busy} onClick={() => void loadQueue(nextCursor)}
            className="theme-button-secondary rounded-full px-4 py-2">Tải trang tiếp</button> : null}
        </nav>
        {selected ? <article className="theme-card space-y-4 rounded-2xl p-5" aria-label="Bản xem trước riêng tư">
          <div><h2 className="text-xl font-semibold">{selected.title}</h2>
            <p className="text-sm theme-muted">Phiên bản {selected.listingVersion} · manifest {selected.manifestRevision} · gửi lúc {new Date(selected.submittedAt).toLocaleString('vi-VN')}</p></div>
          <p className="whitespace-pre-wrap">{selected.description}</p>
          <p className="text-sm">{selected.categoryCode} · {selected.conditionCode}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {selected.images.map(image => <a key={image.assetId} href={image.detail.url} target="_blank" rel="noreferrer"
              className="block"><Image src={image.thumbnail.url} alt={`Ảnh ${image.position + 1} của ${selected.title}`}
                width={960} height={720} unoptimized className="max-h-72 w-full rounded-xl object-contain" />
              <span className="text-xs theme-muted">Mở ảnh chi tiết riêng tư · URL hết hạn {new Date(image.detail.expiresAt).toLocaleTimeString('vi-VN')}</span></a>)}
          </div>
          <label className="block space-y-2 text-sm font-medium">Lý do duyệt hoặc từ chối
            <textarea value={reason} onChange={event => setReason(event.target.value)} maxLength={2000}
              rows={4} className="block w-full rounded-lg border px-3 py-2" aria-describedby="review-reason-help" />
          </label>
          <p id="review-reason-help" className="text-xs theme-muted">Bắt buộc 10–1.000 ký tự sau khi bỏ khoảng trắng đầu/cuối.</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={busy} onClick={() => void decide('APPROVED')}
              className="theme-button-primary rounded-full px-5 py-2">Duyệt nội dung</button>
            <button type="button" disabled={busy} onClick={() => void decide('REJECTED')}
              className="theme-button-secondary rounded-full px-5 py-2">Từ chối</button>
          </div>
        </article> : <p className="theme-muted">Chọn một tin để xem đúng nội dung và ảnh đã gửi.</p>}
      </div>
    </section>
  );
}
