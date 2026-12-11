import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense } from "react";
import SiteFooter from "@/components/SiteFooter";
import SiteHeader from "@/components/SiteHeader";
import { AuthProvider } from "@/features/auth/AuthProvider";
import { SiteBanners } from "@/features/content/ContentPage";
import CookieNotice from "@/features/content/CookieNotice";
import { SITE_NAME } from "@/lib/seo";
import { siteUrl } from "@/lib/siteUrl";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  // Canonical addresses and sharing images are completed with the site's public address (FRONTEND_URL).
  metadataBase: new URL(siteUrl()),
  applicationName: SITE_NAME,
  keywords: ["education consultancy", "college admission guidance", "admission counselling India", "college search", "courses and fees", "scholarships"],
  openGraph: { type: "website", siteName: SITE_NAME, locale: "en_IN", images: ["/udan/campus-life.jpg"] },
  twitter: { card: "summary_large_image" },
  // Google Search Console ownership check (HTML tag method); omitted until the value is set.
  verification: { google: process.env.GOOGLE_SITE_VERIFICATION || undefined },
  title: { default: "UddanPath Consultancy: higher-education admissions in India", template: "%s · UddanPath Consultancy" },
  description: "Explore courses, compare colleges, discover scholarships, and plan your higher education with expert guidance.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en-IN" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-surface focus:p-3">
          Skip to content
        </a>
        <AuthProvider>
          {/* The header highlights the current page (usePathname), which is request-time data on dynamic routes. */}
          <Suspense fallback={<div aria-hidden="true" className="h-16 border-b border-line bg-surface/90" />}>
            <SiteHeader />
          </Suspense>
          <SiteBanners />
          {children}
          <SiteFooter />
          <CookieNotice />
        </AuthProvider>
      </body>
    </html>
  );
}
