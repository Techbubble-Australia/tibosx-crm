"use client";

import { ClientsCrmPage } from "@/components/crm/ClientsCrmPage";

export default function InactiveClientsPage() {
  return <ClientsCrmPage initialStatus="INACTIVE" />;
}
