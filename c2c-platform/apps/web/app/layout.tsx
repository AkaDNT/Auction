import type { Metadata } from "next";
import { QueryProvider } from "@/shared/components/query/query-provider";
import { ThemeProvider } from "@/shared/components/theme/theme-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Auction C2C",
  description: "Clean development base for the Auction C2C platform.",
  robots: {
    index: false,
    follow: false,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="vi" suppressHydrationWarning>
      <body className="min-h-full flex flex-col bg-(--background) text-(--foreground)">
        <QueryProvider>
          <ThemeProvider>{children}</ThemeProvider>
        </QueryProvider>
      </body>
    </html>
  );
}
