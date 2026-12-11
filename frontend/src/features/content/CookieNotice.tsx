"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";

const KEY = "ec_cookie_notice";
const listeners = new Set<() => void>();
let dismissedNow = false;

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
function dismissed() {
  try {
    return dismissedNow || localStorage.getItem(KEY) === "1";
  } catch {
    return dismissedNow; // storage blocked: remembered until the page is reloaded
  }
}
function dismiss() {
  dismissedNow = true;
  try {
    localStorage.setItem(KEY, "1");
  } catch {}
  listeners.forEach((fn) => fn());
}

// A one-time notice. The site uses only what it needs to work (no advertising or analytics cookies), so it
// informs rather than asks. Nothing is rendered on the server.
export default function CookieNotice() {
  const hidden = useSyncExternalStore(subscribe, dismissed, () => true);
  if (hidden) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center p-3">
      <section aria-label="Cookie notice" className="pointer-events-auto flex max-w-2xl flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface p-4 text-sm text-foreground shadow-lg">
        <p className="min-w-0 flex-1 basis-64">
          We use only the cookies and browser storage needed to keep you signed in and remember your choices.{" "}
          <Link href="/cookies" className="font-semibold underline">
            Cookie policy
          </Link>
        </p>
        <button type="button" onClick={dismiss} className="min-h-11 rounded-xl bg-primary px-5 font-semibold text-primary-fg">
          OK
        </button>
      </section>
    </div>
  );
}
