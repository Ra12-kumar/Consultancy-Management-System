// JSON-LD (schema.org) for search engines. Server-only; renders a data script and nothing visible.
import { connection } from "next/server";
import { Suspense } from "react";
import { publicData } from "@/lib/publicData";
import { HOME_DESCRIPTION, SITE_NAME } from "@/lib/seo";
import { siteUrl } from "@/lib/siteUrl";

function JsonLd({ data }: { data: object }) {
  // "<" is escaped so that no text from the database can close the script element.
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }} />;
}

const organisationId = () => `${siteUrl()}/#organisation`;

type Site = { organisation?: { supportEmail?: string; supportPhone?: string } };

// Organisation (with the contact details the footer already publishes), website and home page.
async function HomeData() {
  await connection(); // Contact details and the site address are runtime values.
  const base = siteUrl();
  const org = (await publicData<Site>("/site"))?.organisation;
  const contact = org?.supportPhone || org?.supportEmail
    ? { contactPoint: { "@type": "ContactPoint", contactType: "customer support", ...(org.supportPhone && { telephone: org.supportPhone }), ...(org.supportEmail && { email: org.supportEmail }), areaServed: "IN" } }
    : {};
  return (
    <JsonLd
      data={{
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "Organization", "@id": organisationId(), name: SITE_NAME, url: base, logo: `${base}/udan/udpath-logo.png`, ...contact },
          { "@type": "WebSite", "@id": `${base}/#website`, name: SITE_NAME, url: base, inLanguage: "en-IN", publisher: { "@id": organisationId() } },
          { "@type": "WebPage", "@id": `${base}/#webpage`, url: base, name: SITE_NAME, description: HOME_DESCRIPTION, isPartOf: { "@id": `${base}/#website` }, about: { "@id": organisationId() } },
        ],
      }}
    />
  );
}

export function HomeStructuredData() {
  return (
    <Suspense fallback={null}>
      <HomeData />
    </Suspense>
  );
}

export function AdmissionServiceData() {
  const base = siteUrl();
  return (
    <JsonLd
      data={{
        "@context": "https://schema.org",
        "@type": "Service",
        name: "Admission guidance",
        serviceType: "Higher-education admission counselling",
        url: `${base}/admission-process`,
        areaServed: { "@type": "Country", name: "India" },
        provider: { "@type": "Organization", "@id": organisationId(), name: SITE_NAME, url: base },
      }}
    />
  );
}

// Home > section > record, for a college or scholarship page.
async function Breadcrumbs({ params, section, label }: { params: Promise<{ slug: string }>; section: "colleges" | "scholarships"; label: string }) {
  const { slug } = await params;
  const record = await publicData<{ name: string }>(`/${section}/${encodeURIComponent(slug)}`);
  if (!record) return null;
  const base = siteUrl();
  const trail = [["Home", base], [label, `${base}/${section}`], [record.name, `${base}/${section}/${slug}`]];
  return <JsonLd data={{ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: trail.map(([name, item], i) => ({ "@type": "ListItem", position: i + 1, name, item })) }} />;
}

export function BreadcrumbData(props: Parameters<typeof Breadcrumbs>[0]) {
  return (
    <Suspense fallback={null}>
      <Breadcrumbs {...props} />
    </Suspense>
  );
}
