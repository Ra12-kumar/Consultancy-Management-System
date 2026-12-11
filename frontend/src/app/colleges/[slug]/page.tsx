import { BreadcrumbData } from "@/features/seo/StructuredData";
import { publicData } from "@/lib/publicData";
import { NO_INDEX, pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import { Suspense } from "react";
import { Skeleton } from "@/components/ui/Feedback";
import CollegeDetail from "@/features/catalog/CollegeDetail";

export async function generateMetadata({ params }: PageProps<"/colleges/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const college = await publicData<{ name: string; city?: string; state?: string; isSample?: boolean }>(`/colleges/${encodeURIComponent(slug)}`);
  if (college === null) return { title: "College details", robots: NO_INDEX };
  if (!college) return { title: "College details" };
  const place = [college.city, college.state].filter(Boolean).join(", ");
  const meta = pageMetadata({ title: college.name, description: `${college.name}${place ? `, ${place}` : ""}: courses, fees, approvals and admission information.`, path: `/colleges/${slug}` });
  // Sample (fictional) records are never offered to search engines.
  return college.isSample ? { ...meta, robots: NO_INDEX } : meta;
}

// The slug is only known at request time (no generateStaticParams), so useParams needs a Suspense boundary.
export default function CollegePage({ params }: PageProps<"/colleges/[slug]">) {
  return (
    <>
      <BreadcrumbData params={params} section="colleges" label="Colleges" />
      <Suspense fallback={<main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6"><Skeleton className="h-64" /></main>}>
        <CollegeDetail />
      </Suspense>
    </>
  );
}
