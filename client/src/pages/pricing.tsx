import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { CheckCircle2, FileDown, Ruler, Search } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { formatEstimateDate, formatEstimatePrice } from "@shared/estimate";

export interface PricingRow {
  jobId: string; title: string; status: string; clientName: string | null; address: string | null; createdAt: string;
  lineCount: number; total: number; totalHigh: number | null;
  latest: { id: string; version: number; date: string; sentAt: string | null; acceptedAt: string | null } | null;
}

const STATUS_LABELS: Record<string, string> = { quoted: "Quoted", scheduled: "Scheduled", in_progress: "In progress", completed: "Completed" };

/** Where the job's estimate stands, in a few words. */
export function estimateState(row: PricingRow) {
  if (row.lineCount === 0) return "No pricing yet";
  if (!row.latest) return "Estimate not sent";
  if (row.latest.acceptedAt) return `Accepted · version ${row.latest.version}`;
  if (row.latest.sentAt) return `Sent ${formatEstimateDate(row.latest.sentAt.slice(0, 10))} · version ${row.latest.version}`;
  return `Version ${row.latest.version} saved, not sent`;
}

/** Quoted jobs first (they're waiting on an estimate), then newest first. */
export function sortPricingRows(rows: PricingRow[]) {
  return [...rows].sort((a, b) => Number(b.status === "quoted") - Number(a.status === "quoted") || b.createdAt.localeCompare(a.createdAt));
}

export default function Pricing() {
  const [query, setQuery] = useState("");
  const { data, isLoading, isError, refetch } = useQuery<PricingRow[]>({ queryKey: ["/api/pricing"] });
  const needle = query.trim().toLowerCase();
  const rows = sortPricingRows(data ?? []).filter((row) =>
    !needle || [row.title, row.clientName, row.address].some((text) => text?.toLowerCase().includes(needle)));

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto">
      <div className="mb-6">
        <h1 className="text-3xl font-semibold">Pricing</h1>
        <p className="text-muted-foreground mt-1">Price each job, then send the estimate. Quoted jobs come first.</p>
      </div>

      <div className="relative mb-4 max-w-sm">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" placeholder="Search jobs or clients" value={query} onChange={(event) => setQuery(event.target.value)} data-testid="input-pricing-search" />
      </div>

      {isLoading ? (
        <div className="space-y-3">{[0, 1, 2].map((row) => <Skeleton key={row} className="h-20 w-full" />)}</div>
      ) : isError ? (
        <Card><CardContent className="py-8 text-center text-sm">
          <p>Pricing couldn’t be loaded.</p>
          <Button variant="ghost" className="mt-1 underline" onClick={() => void refetch()}>Try again</Button>
        </CardContent></Card>
      ) : rows.length === 0 ? (
        <Card><CardContent className="py-12 text-center">
          <Ruler className="mx-auto mb-3 h-10 w-10 text-muted-foreground" />
          <p className="font-medium">{needle ? "No jobs match that search." : "No jobs yet."}</p>
          {!needle && <Button asChild className="mt-4"><Link href="/jobs?new=1">Add a job</Link></Button>}
        </CardContent></Card>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => (
            <li key={row.jobId}>
              <Card data-testid={`pricing-row-${row.jobId}`}>
                <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{row.title}</span>
                      <Badge variant="outline" className="text-xs">{STATUS_LABELS[row.status] ?? row.status}</Badge>
                    </div>
                    <p className="text-sm text-muted-foreground truncate">{[row.clientName, row.address].filter(Boolean).join(" · ")}</p>
                    <p className="mt-1 flex items-center gap-1 text-sm" data-testid={`pricing-state-${row.jobId}`}>
                      {row.latest?.acceptedAt && <CheckCircle2 className="h-3.5 w-3.5 text-primary" />}
                      {estimateState(row)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
                    <span className="font-mono font-medium tabular-nums" data-testid={`pricing-total-${row.jobId}`}>
                      {row.lineCount > 0 ? formatEstimatePrice(row.total, row.totalHigh) : "—"}
                    </span>
                    <div className="flex gap-2">
                      <Button asChild variant="outline" size="sm">
                        <Link href={`/jobs/${row.jobId}/line-items`} data-testid={`button-pricing-${row.jobId}`}><Ruler className="h-4 w-4 mr-1.5" />Pricing</Link>
                      </Button>
                      {row.lineCount > 0 ? (
                        <Button asChild size="sm">
                          <Link href={`/jobs/${row.jobId}/estimate`} data-testid={`button-estimate-${row.jobId}`}><FileDown className="h-4 w-4 mr-1.5" />Estimate</Link>
                        </Button>
                      ) : (
                        <Button size="sm" disabled title="Add pricing first" data-testid={`button-estimate-${row.jobId}`}><FileDown className="h-4 w-4 mr-1.5" />Estimate</Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
