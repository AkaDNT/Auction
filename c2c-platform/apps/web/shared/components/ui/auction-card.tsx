import Image from "next/image";

import { CountdownText } from "./countdown-text";

export type AuctionCardView = {
  title: string;
  categoryLabel: string;
  currentPriceLabel: string;
  endsAt: string;
  sellerLabel: string;
  imageUrl: string;
};

type AuctionCardProps = {
  auction: AuctionCardView;
  featured?: boolean;
};

/** Presentation only. Auction state and business rules belong to the server. */
export function AuctionCard({ auction, featured = false }: AuctionCardProps) {
  return (
    <article
      className={`theme-card rounded-2xl ${featured ? "p-6" : "p-5"}`}
    >
      <div
        className={`relative mb-4 overflow-hidden rounded-xl border border-theme-line ${
          featured ? "h-56 sm:h-72" : "h-44"
        }`}
      >
        <Image
          src={auction.imageUrl}
          alt={auction.title}
          fill
          className="object-cover"
          sizes="(max-width: 640px) 100vw, 40vw"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black/65 via-black/20 to-transparent" />
        <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between gap-2">
          <span className="rounded-full border border-white/25 bg-black/35 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-white/90 backdrop-blur">
            {auction.categoryLabel}
          </span>
          <span className="rounded-full border border-white/25 bg-black/35 px-2.5 py-1 text-[11px] font-semibold text-white/90 backdrop-blur">
            <CountdownText timeEnd={auction.endsAt} />
          </span>
        </div>
      </div>

      <div className="space-y-4">
        <h2
          className={`font-semibold text-theme-heading ${featured ? "text-2xl" : "text-lg"}`}
        >
          {auction.title}
        </h2>
        <div className="theme-surface-strong grid grid-cols-2 gap-3 rounded-xl p-4 text-sm">
          <div>
            <p className="text-xs uppercase tracking-[0.12em] text-theme-muted">
              Giá hiển thị
            </p>
            <p className="font-semibold text-theme-heading">
              {auction.currentPriceLabel}
            </p>
          </div>
          <div>
            <p className="text-xs uppercase tracking-[0.12em] text-theme-muted">
              Thời gian còn lại
            </p>
            <p className="font-semibold text-theme-heading">
              <CountdownText timeEnd={auction.endsAt} />
            </p>
          </div>
        </div>
        <p className="text-sm text-theme-muted">
          Người bán hiển thị: {auction.sellerLabel}
        </p>
      </div>
    </article>
  );
}
