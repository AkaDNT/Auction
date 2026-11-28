import Link from "next/link";

import { AuthPanel } from "@/shared/components/auth/auth-panel";
import { ThemeToggle } from "@/shared/components/theme/theme-toggle";

export default function HomePage() {
  return (
    <main className="theme-page flex min-h-screen flex-col">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between px-5 py-6 sm:px-8">
        <p className="text-sm font-semibold uppercase tracking-[0.2em] theme-primary">
          Auction C2C
        </p>
        <ThemeToggle />
      </header>
      <section className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-5 pb-20 sm:px-8">
        <span className="theme-eyebrow w-fit">Development foundation</span>
        <h1 className="mt-6 max-w-3xl text-4xl font-semibold tracking-tight theme-heading sm:text-6xl">
          Nền tảng sạch để bắt đầu xây dựng Auction C2C.
        </h1>
        <p className="mt-6 max-w-2xl text-base leading-8 theme-muted sm:text-lg">
          UI preview vẫn chỉ dùng dữ liệu mẫu. Luồng phiên đăng nhập local đã
          được nối để kiểm tra contract; listing, đấu giá và thanh toán chưa
          được triển khai.
        </p>
        <div className="theme-surface mt-8 max-w-xl rounded-2xl p-5">
          <AuthPanel />
        </div>
        <Link href="/seller/listings" className="theme-button-primary mt-5 inline-flex w-fit rounded-full px-5 py-3 text-sm font-semibold transition">
          Quản lý bản nháp người bán
        </Link>
        <Link href="/ui" className="theme-button-secondary mt-5 inline-flex w-fit rounded-full px-5 py-3 text-sm font-semibold transition">
          Mở UI preview
        </Link>
      </section>
      <footer className="mx-auto w-full max-w-5xl px-5 py-6 text-xs theme-muted sm:px-8">
        Chưa có listing, đấu giá hoặc dữ liệu giao dịch thật.
      </footer>
    </main>
  );
}
