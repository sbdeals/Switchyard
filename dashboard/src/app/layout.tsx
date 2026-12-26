import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { ThemeProvider } from "@/components/ThemeProvider";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { POPSTATE_GUARD_SCRIPT } from "@/lib/popstate-guard";
import "./globals.css";

// Use the variable Latin fonts shipped in our pinned Next package. Self-hosted
// builds can run offline, with no dependency on Google Fonts at build time.
const geistSans = localFont({
  variable: "--font-geist-sans",
  src: "../../node_modules/next/dist/next-devtools/server/font/geist-latin.woff2",
  weight: "100 900",
});
const geistMono = localFont({
  variable: "--font-geist-mono",
  src: "../../node_modules/next/dist/next-devtools/server/font/geist-mono-latin.woff2",
  weight: "100 900",
});

export const viewport: Viewport = { viewportFit: "cover" };

export const metadata: Metadata = {
  title: "Switchyard — Databases",
  description: "A Railway-style control plane for Dokploy.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      data-theme="dark"
      data-theme-preference="dark"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <script id="switchyard-popstate-guard" dangerouslySetInnerHTML={{ __html: POPSTATE_GUARD_SCRIPT }} />
      </head>
      <body className="min-h-full font-sans">
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
