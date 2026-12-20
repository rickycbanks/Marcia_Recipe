"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

/** Matches the dedicated print route: /recipes/<slug>/print */
const PRINT_VIEW_PATH = /^\/recipes\/[^/]+\/print\/?$/;

/**
 * Renders site chrome (header, footer, skip link) everywhere except the
 * dedicated recipe print view, which renders only the recipe itself.
 */
export function HideOnPrintView({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  if (pathname && PRINT_VIEW_PATH.test(pathname)) return null;
  return <>{children}</>;
}
