import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Neo-brutalist type: Archivo (black) for display, Space Grotesk for text,
// JetBrains Mono for labels. Noto Sans Devanagari picks up Hindi glyphs.
// Self-hosted from @fontsource-variable so the build never fetches from Google Fonts,
// which failed intermittently in CI and blocked production deploys.
const display = localFont({ variable: "--font-display-face", src: "../node_modules/@fontsource-variable/archivo/files/archivo-latin-wght-normal.woff2", weight: "700 900" });
const body = localFont({ variable: "--font-body", src: "../node_modules/@fontsource-variable/space-grotesk/files/space-grotesk-latin-wght-normal.woff2", weight: "300 700" });
const mono = localFont({ variable: "--font-mono-face", src: "../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2", weight: "400 700" });
const deva = localFont({ variable: "--font-deva", src: "../node_modules/@fontsource-variable/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-wght-normal.woff2", weight: "400 700" });

export const metadata: Metadata = {
  title: "Dukaan Saathi",
  description: "An AI stock assistant for kiranas: fewer expiries, fewer empty shelves, every order within budget and approved by the owner.",
  applicationName: "Dukaan Saathi",
  appleWebApp: { capable: true, title: "Dukaan Saathi", statusBarStyle: "default" },
  icons: { icon: "/icon.svg", apple: "/icon.svg" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#f3f0e7",
  colorScheme: "light",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className={`${display.variable} ${body.variable} ${mono.variable} ${deva.variable} antialiased`}>{children}</body>
    </html>
  );
}
