"use client";

import type { SiteInfo } from "@/features/content/ContentPage";
import { useApiData } from "@/hooks/useApiData";
import { waHref } from "@/lib/whatsapp";
import { apiGet } from "@/services/api";

// WhatsApp chat link for the organisation number that admins set under Site settings (null until one is set).
// Opening it starts a chat; it does not place a call.
export function useWhatsAppLink(text?: string): string | null {
  const site = useApiData((signal) => apiGet<SiteInfo>("/site", { signal }).catch(() => null), []);
  return waHref(site.data?.organisation?.whatsapp, text);
}
