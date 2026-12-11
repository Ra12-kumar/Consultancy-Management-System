import type { MetadataRoute } from "next";
import { cacheLife } from "next/cache";
import { connection } from "next/server";
import { siteUrl } from "@/lib/siteUrl";

const PAGES = ["", "/about", "/admission-process", "/colleges", "/courses", "/scholarships", "/faq", "/enquire", "/register", "/privacy", "/terms", "/cookies"];
// At 50 records a request, up to 2,000 colleges and 2,000 scholarships are listed.
const MAX_REQUESTS = 40;

type Listing = { data?: Array<{ slug?: string; isSample?: boolean }>; meta?: { totalPages?: number } };

// Slugs of published records from the public API. A failure throws, so it is never cached.
async function publishedSlugs(resource: "colleges" | "scholarships") {
  "use cache";
  cacheLife("hours");
  const api = (process.env.API_INTERNAL_URL || "http://localhost:5100").replace(/\/+$/, "");
  const slugs: string[] = [];
  for (let page = 1, pages = 1; page <= Math.min(pages, MAX_REQUESTS); page += 1) {
    const res = await fetch(`${api}/api/${resource}?limit=50&page=${page}`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Sitemap: ${resource} answered ${res.status}`);
    const body = (await res.json()) as Listing;
    // Sample (fictional) records are never offered to search engines.
    slugs.push(...(body.data ?? []).flatMap((r) => (r.slug && !r.isSample ? [r.slug] : [])));
    pages = body.meta?.totalPages ?? 1;
  }
  return slugs;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection(); // Built on request: the catalogue and the site address are runtime values.
  const base = siteUrl();
  const [colleges, scholarships] = await Promise.all(
    // If the API is unreachable the fixed pages are still listed.
    (["colleges", "scholarships"] as const).map((r) => publishedSlugs(r).catch(() => [])),
  );
  return [...PAGES, ...colleges!.map((s) => `/colleges/${s}`), ...scholarships!.map((s) => `/scholarships/${s}`)].map((path) => ({ url: `${base}${path}` }));
}
