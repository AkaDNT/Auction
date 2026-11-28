import Link from 'next/link';

import { SellerListingEditor } from '@/shared/components/seller-listing-editor';
import { ThemeToggle } from '@/shared/components/theme/theme-toggle';

export const metadata = {
  title: 'Bản nháp người bán | Auction C2C',
  robots: { index: false, follow: false },
};

export default function SellerListingsPage() {
  return (
    <main className="theme-page min-h-screen px-5 py-8 sm:px-8 sm:py-12">
      <div className="mx-auto max-w-5xl space-y-8">
        <nav className="flex items-center justify-between">
          <Link href="/" className="text-sm font-semibold theme-primary">Auction C2C</Link>
          <ThemeToggle />
        </nav>
        <SellerListingEditor />
      </div>
    </main>
  );
}
