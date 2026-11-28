import type { Metadata } from 'next';
import { AuthPanel } from '@/shared/components/auth/auth-panel';
import { ListingModerationWorkspace } from '@/shared/components/moderation/listing-moderation-workspace';

export const metadata: Metadata = {
  title: 'Kiểm duyệt tin đăng | Auction C2C',
  robots: { index: false, follow: false },
};

export default function ListingModerationPage() {
  return <main className="theme-page min-h-screen px-5 py-8 sm:px-8">
    <div className="mx-auto max-w-6xl space-y-8">
      <section className="theme-card rounded-2xl p-5" aria-label="Trạng thái phiên moderator">
        <h2 className="mb-3 text-sm font-semibold">Phiên và xác minh quyền</h2>
        <AuthPanel />
      </section>
      <ListingModerationWorkspace />
    </div>
  </main>;
}
