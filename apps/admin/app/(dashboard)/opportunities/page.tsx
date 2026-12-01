"use client";

import { Suspense } from "react";
import { PlanningPipelinePage } from "@/components/crm/PlanningPipelinePage";

/** TIBOSX CRM Screens – Planning */
export default function OpportunitiesIndexPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-40 items-center justify-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-zinc-900 border-t-transparent" />
        </div>
      }
    >
      <PlanningPipelinePage />
    </Suspense>
  );
}
