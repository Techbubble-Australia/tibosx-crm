"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { adminFetch } from "@/lib/admin-api";
import { ClientsOnlyGuard } from "@/components/ClientsOnlyGuard";
import {
  CrmPageHeader,
  CrmPrimaryButton,
  CrmSegmentTabs,
} from "@/components/crm/CrmPageChrome";

type Quote = {
  id: string;
  quoteNumber: string;
  title: string;
  status: string;
  currency: string;
  totalAmount: number;
  client: { id: string; name: string } | null;
  opportunity: { id: string; name: string } | null;
  createdAt: string;
};

function formatMoney(currency: string, amount: number) {
  return `${currency} ${new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)}`;
}

export default function QuotesPage() {
  const [rows, setRows] = useState<Quote[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void adminFetch("/api/admin/crm/quotes")
      .then((res) => res.json())
      .then((data) => setRows((data.data ?? []) as Quote[]))
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  const counts = useMemo(() => {
    const sent = rows.filter((r) => /sent|awaiting|pending/i.test(r.status)).length;
    const accepted = rows.filter((r) => /accept|won|approved/i.test(r.status)).length;
    const awaiting = rows.filter((r) => /await|review|approval/i.test(r.status)).length;
    return { sent, accepted, awaiting, total: rows.length };
  }, [rows]);

  return (
    <ClientsOnlyGuard>
      <div className="space-y-5">
        <CrmPageHeader
          title="Sales"
          subtitle="Deals, quotes and forecast"
          actions={
            <CrmPrimaryButton href="/quotes/new">
              <Plus className="h-4 w-4" /> New quote
            </CrmPrimaryButton>
          }
        />

        <CrmSegmentTabs
          activeId="quotes"
          tabs={[
            { id: "pipeline", label: "Pipeline", href: "/sales/dashboard" },
            { id: "quotes", label: "Quotes", href: "/quotes" },
          ]}
        />

        <div className="flex flex-wrap gap-3 text-sm text-zinc-600 dark:text-zinc-300">
          <span className="rounded-full bg-zinc-100 px-3 py-1 dark:bg-zinc-800">
            Sent <strong className="ml-1 text-zinc-900 dark:text-zinc-100">{counts.sent}</strong>
          </span>
          <span className="rounded-full bg-zinc-100 px-3 py-1 dark:bg-zinc-800">
            Accepted <strong className="ml-1 text-zinc-900 dark:text-zinc-100">{counts.accepted}</strong>
          </span>
          <span className="rounded-full bg-zinc-100 px-3 py-1 dark:bg-zinc-800">
            Awaiting approval{" "}
            <strong className="ml-1 text-zinc-900 dark:text-zinc-100">{counts.awaiting}</strong>
          </span>
          <span className="rounded-full bg-zinc-100 px-3 py-1 dark:bg-zinc-800">
            Total <strong className="ml-1 text-zinc-900 dark:text-zinc-100">{counts.total}</strong>
          </span>
        </div>

        {loading ? (
          <div className="flex h-64 items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-black border-t-transparent dark:border-white" />
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900">
            <table className="w-full text-sm">
              <thead className="border-b border-gray-200 bg-gray-50 dark:border-gray-700 dark:bg-gray-800">
                <tr>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Number</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Title</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Client</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Status</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Total</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-600 dark:text-gray-300">Opportunity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-gray-400">
                      No quotes yet.
                    </td>
                  </tr>
                ) : (
                  rows.map((row) => (
                    <tr key={row.id}>
                      <td className="px-4 py-3">
                        <Link
                          href={`/quotes/${row.id}`}
                          className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {row.quoteNumber}
                        </Link>
                      </td>
                      <td className="px-4 py-3 text-gray-900 dark:text-gray-100">
                        <Link href={`/quotes/${row.id}`} className="hover:underline">
                          {row.title}
                        </Link>
                      </td>
                      <td className="px-4 py-3 text-gray-600 dark:text-gray-400">
                        {row.client?.name ?? "—"}
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                          {row.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 tabular-nums text-gray-600 dark:text-gray-400">
                        {formatMoney(row.currency, row.totalAmount)}
                      </td>
                      <td className="px-4 py-3 text-gray-600 dark:text-gray-400">
                        {row.opportunity ? (
                          <Link
                            href={`/opportunities/${row.opportunity.id}`}
                            className="text-blue-600 hover:underline dark:text-blue-400"
                          >
                            {row.opportunity.name}
                          </Link>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </ClientsOnlyGuard>
  );
}
