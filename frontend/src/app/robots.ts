import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { siteUrl } from "@/lib/siteUrl";

// Signed-in areas and emailed-link pages are kept out of search engines. /api stays crawlable: public pages load
// their content through it, so blocking it would leave crawlers with empty pages.
export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection(); // FRONTEND_URL is read when the request arrives, not when the image is built.
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/admin", "/counsellor", "/student", "/reset-password", "/set-password", "/verify-email"] },
    sitemap: `${siteUrl()}/sitemap.xml`,
  };
}
