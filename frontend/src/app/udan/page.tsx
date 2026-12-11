import { HomeStructuredData } from "@/features/seo/StructuredData";
import { HOME_DESCRIPTION, pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import UdanLanding from "@/features/landing/UdanLanding";

export const metadata: Metadata = pageMetadata({ title: "UddanPath Consultancy · Find your way forward", description: HOME_DESCRIPTION, path: "/", absolute: true });

export default function UdanPage() {
  return (
    <>
      <HomeStructuredData />
      <UdanLanding />
    </>
  );
}
