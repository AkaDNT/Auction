import type { Metadata } from "next";

import { AuctionCard } from "@/shared/components/ui/auction-card";
import { AuctionImageGallery } from "@/shared/components/ui/auction-image-gallery";

export const metadata: Metadata = {
  title: "UI preview | Auction C2C",
  robots: { index: false, follow: false },
};

const previewAuction = {
  title: "Thẻ giao diện phiên đấu giá",
  categoryLabel: "Preview",
  currentPriceLabel: "Dữ liệu mẫu",
  endsAt: "2027-01-01T00:00:00.000Z",
  sellerLabel: "Không đại diện cho người dùng thật",
  imageUrl: "/auction-icon.png",
};

export default function UiPreviewPage() {
  return (
    <main className="theme-page min-h-screen px-5 py-8 sm:px-8 sm:py-12">
      <div className="mx-auto max-w-5xl space-y-8">
        <header className="theme-callout rounded-3xl p-6 sm:p-8">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] theme-primary">
            Internal preview
          </p>
          <h1 className="mt-3 text-3xl font-semibold theme-heading">
            Component UI được giữ lại
          </h1>
          <p className="mt-3 max-w-2xl text-sm leading-7 theme-muted">
            Nội dung ở trang này là fixture tĩnh để xem lại giao diện. Không có
            listing, seller, giá hoặc trạng thái phiên thật.
          </p>
        </header>

        <section className="grid gap-6 lg:grid-cols-2">
          <AuctionCard auction={previewAuction} />
          <section className="theme-card rounded-2xl p-5 sm:p-6">
            <h2 className="text-lg font-semibold theme-heading">
              Gallery và lightbox
            </h2>
            <AuctionImageGallery
              images={["/auction-icon.png"]}
              title="Ảnh fixture nội bộ"
            />
          </section>
        </section>
      </div>
    </main>
  );
}
