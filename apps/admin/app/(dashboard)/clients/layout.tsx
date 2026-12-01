"use client";

import { ClientsOnlyGuard } from "@/components/ClientsOnlyGuard";

/** Clients chrome lives on each page (Clients | Onboarding). Status is a filter, not a sub-menu. */
export default function ClientsLayout({ children }: { children: React.ReactNode }) {
  return <ClientsOnlyGuard>{children}</ClientsOnlyGuard>;
}
