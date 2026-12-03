"use client";

import { useEffect, useState } from "react";

// The latest `value`, once it has stopped changing for `delayMs` (so a search box sends one request per pause,
// not one per keystroke).
export function useDebouncedValue<T>(value: T, delayMs = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
