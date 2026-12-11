// Server-side reads of the PUBLIC API (no cookies), used only for page metadata and structured data.
import { cacheLife } from "next/cache";

// A failure throws, so it is never cached.
async function read<T>(path: string): Promise<T | null> {
  "use cache";
  cacheLife("minutes");
  const api = (process.env.API_INTERNAL_URL || "http://localhost:5100").replace(/\/+$/, "");
  const res = await fetch(`${api}/api${path}`, { signal: AbortSignal.timeout(5000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return ((await res.json()) as { data: T }).data;
}

// The record, null when it does not exist, or undefined when the API could not be reached.
export const publicData = <T>(path: string) => read<T>(path).catch(() => undefined);
