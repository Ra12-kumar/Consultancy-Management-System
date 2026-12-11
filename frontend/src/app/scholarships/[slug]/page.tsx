import { BreadcrumbData } from "@/features/seo/StructuredData";
import { publicData } from "@/lib/publicData";
import { NO_INDEX, pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import { Suspense } from "react";
import { Skeleton } from "@/components/ui/Feedback";
import { ScholarshipDetail } from "@/features/scholarships/Scholarships";

export async function generateMetadata({ params }: PageProps<"/scholarships/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const item = await publicData<{ name: string; providerName?: string; isSample?: boolean }>(`/scholarships/${encodeURIComponent(slug)}`);
  if (item === null) return { title: "Scholarship", robots: NO_INDEX };
  if (!item) return { title: "Scholarship" };
  const meta = pageMetadata({ title: item.name, description: `${item.name}${item.providerName ? ` from ${item.providerName}` : ""}: benefit, eligibility and how to apply.`, path: `/scholarships/${slug}` });
  return item.isSample ? { ...meta, robots: NO_INDEX } : meta;
}

// Reads the URL parameter at request time, so it renders inside Suspense (Cache Components).
export default function Page({ params }: PageProps<"/scholarships/[slug]">) {
  return (
    <>
      <BreadcrumbData params={params} section="scholarships" label="Scholarships" />
      <Suspense fallback={<Skeleton className="h-96" />}>
        <ScholarshipDetail />
      </Suspense>
    </>
  );
}
