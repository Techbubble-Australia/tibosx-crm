"use client";

import { Suspense } from "react";
import { EngagementInboundPage } from "@/components/crm/EngagementInboundPage";

/** TIBOSX CRM Screens – Engagement */
export default function LeadsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-40 items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-zinc-900 border-t-transparent" />
        </div>
      }
    >
      <EngagementInboundPage />
    </Suspense>
  );
}
