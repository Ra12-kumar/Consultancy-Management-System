// Search-engine and social-sharing metadata for the public pages. Only facts shown on the site are used here.
import type { Metadata } from "next";

export const SITE_NAME = "UddanPath Consultancy";
export const HOME_DESCRIPTION = "Discover colleges, make sense of your options, and move through admissions with a plan built around you.";

const SHARE_IMAGE = { url: "/udan/campus-life.jpg", width: 1152, height: 928, alt: "Students walking through the courtyard of a college campus" };

// Signed-in areas and account pages: never listed in search results (sign-in itself still protects them).
export const NO_INDEX: NonNullable<Metadata["robots"]> = { index: false, follow: false };

// Title, description, canonical address and sharing previews for one public page. `absolute` keeps a title as it
// is, without the " · UddanPath Consultancy" ending.
export function pageMetadata({ title, description, path, absolute = false }: { title: string; description: string; path: string; absolute?: boolean }): Metadata {
  const shared = absolute ? title : `${title} · ${SITE_NAME}`;
  return {
    title: absolute ? { absolute: title } : title,
    description,
    alternates: { canonical: path },
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_IN", url: path, title: shared, description, images: [SHARE_IMAGE] },
    twitter: { card: "summary_large_image", title: shared, description, images: [SHARE_IMAGE.url] },
  };
}
