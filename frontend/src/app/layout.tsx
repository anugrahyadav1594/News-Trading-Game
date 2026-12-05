import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "NEWS TRADING — MTT | Mumbai Trading Tournament (Quantrelic Analytics)",
  description:
    "Simulated equity trading terminal with 10-second OHLC candlestick playback, order book, positions and account summary for the Mumbai Trading Tournament.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-terminal-bg text-terminal-text antialiased">
        {children}
      </body>
    </html>
  );
}
