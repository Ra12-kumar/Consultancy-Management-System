import { HomeStructuredData } from "@/features/seo/StructuredData";
import { HOME_DESCRIPTION, pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import UdanLanding from "@/features/landing/UdanLanding";

// The home page is the UddanPath Consultancy landing page (also at /udan). The previous home page is kept in features/home/ClassicHome.tsx.
export const metadata: Metadata = pageMetadata({ title: "UddanPath Consultancy · Find your way forward", description: HOME_DESCRIPTION, path: "/", absolute: true });

export default function Home() {
  return (
    <>
      <HomeStructuredData />
      <UdanLanding />
    </>
  );
}
