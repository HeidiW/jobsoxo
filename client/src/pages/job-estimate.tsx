import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation, useParams } from "wouter";
import { ArrowLeft, CheckCircle2, Download, FileText, Mail, Receipt } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import type { Client, Job } from "@shared/schema";
import type { JobSafeguards } from "@/components/pricing/agreed-pricing";
import {
  defaultEstimateTitle, estimateLineParts, estimateProjectLine, estimateTotalText, formatEstimateDate,
  type EstimateDocument, type EstimateOptions,
} from "@shared/estimate";

interface EstimateSummary {
  id: string; version: number; title: string; date: string; total: number; totalHigh: number | null; showTotal: boolean;
  sentAt: string | null; sentTo: string[]; acceptedAt: string | null; createdAt: string;
}
interface Preview { document: EstimateDocument; savedAs: EstimateSummary | null }

/** Today in the browser's time zone, as YYYY-MM-DD. */
export function localToday(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function useDebounced<T>(value: T, ms = 400) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

function download(estimateId: string, format: "pdf" | "docx") {
  const link = document.createElement("a");
  link.href = `/api/estimates/${estimateId}/file.${format}`;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

const shortDate = (value: string) => new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** The estimate as the client will see it, from the same document as the PDF and Word file. */
export function EstimatePreview({ doc }: { doc: EstimateDocument }) {
  const hasAlternates = doc.sections.some((section) => section.lines.some((line) => line.kind === "alternate"));
  const site = estimateProjectLine(doc);
  return (
    <div className="mx-auto w-full max-w-[720px] rounded-md border bg-white p-6 text-[#1a1a1a] shadow-sm sm:p-10" data-testid="estimate-preview">
      <div className="border-b border-[#31572c] pb-3">
        <p className="text-xl font-bold text-[#31572c]">{doc.company.name}</p>
        {doc.company.address && <p className="text-xs text-[#666]">{doc.company.address}</p>}
        {(doc.company.phone || doc.company.email) && <p className="text-xs text-[#666]">{[doc.company.phone, doc.company.email].filter(Boolean).join(" · ")}</p>}
      </div>
      <p className="mt-3 text-[#31572c]" data-testid="estimate-date">{formatEstimateDate(doc.date)}</p>
      <h2 className="mt-5 text-lg font-bold" data-testid="estimate-title">{doc.title}</h2>
      {site && <p className="text-sm text-[#666]" data-testid="estimate-site">{site}</p>}
      {doc.sections.length === 0 && <p className="mt-4 text-sm italic text-[#666]">No pricing on this job yet.</p>}
      {doc.sections.map((section, sectionIndex) => (
        <div key={sectionIndex} className="mt-6">
          {section.title && <p className="mb-1.5 text-sm font-bold uppercase">{section.title}</p>}
          {section.lines.map((line, lineIndex) => {
            const { label, price } = estimateLineParts(line);
            return (
              <div key={lineIndex} className="mb-3.5 flex items-start justify-between gap-4 text-[15px] leading-relaxed" data-testid={`estimate-line-${sectionIndex}-${lineIndex}`}>
                <span className={`min-w-0 whitespace-pre-line ${line.kind === "note" ? "italic text-[#666]" : ""}`}>{label}</span>
                {price && <span className={`shrink-0 text-right tabular-nums ${line.kind === "alternate" ? "" : "font-bold"}`}>{price}</span>}
              </div>
            );
          })}
        </div>
      ))}
      {doc.showTotal && (
        <>
          <div className="mt-4 flex items-start justify-between gap-4 border-t-2 border-[#1a1a1a] pt-2 font-bold" data-testid="estimate-total">
            <span>TOTAL</span><span className="tabular-nums">{estimateTotalText(doc)}</span>
          </div>
          {hasAlternates && <p className="text-xs italic text-[#666]">Alternates are not included in the total.</p>}
        </>
      )}
      {doc.presentedTo && <p className="mt-8 text-xs text-[#666]">Presented to {doc.presentedTo.replace(/\.$/, "")}.</p>}
    </div>
  );
}

function SendDialog({ open, onOpenChange, client, onSend, sending }: {
  open: boolean; onOpenChange: (open: boolean) => void; client: Client | undefined;
  onSend: (to: string[], message: string) => void; sending: boolean;
}) {
  const known = [client?.email, ...(client?.additionalEmails ?? [])].filter((email): email is string => !!email?.trim());
  const [chosen, setChosen] = useState<string[]>([]);
  const [extra, setExtra] = useState("");
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (open) { setChosen(client?.email ? [client.email] : []); setExtra(""); setMessage(""); }
  }, [open, client?.email]);
  const extras = extra.split(/[,;\s]+/).map((email) => email.trim()).filter(Boolean);
  const to = [...chosen, ...extras];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Send estimate</DialogTitle></DialogHeader>
        <div className="space-y-4">
          {known.length > 0 && (
            <div className="space-y-2">
              <Label>Send to</Label>
              {known.map((email) => (
                <label key={email} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={chosen.includes(email)} onCheckedChange={(checked) => setChosen((list) => checked === true ? [...list, email] : list.filter((item) => item !== email))} data-testid={`checkbox-send-${email}`} />
                  {email}
                </label>
              ))}
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="estimate-extra-emails">{known.length ? "Also send to" : "Send to"}</Label>
            <Input id="estimate-extra-emails" placeholder="name@company.com, another@company.com" value={extra} onChange={(event) => setExtra(event.target.value)} data-testid="input-send-extra" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="estimate-message">Message <span className="font-normal text-muted-foreground">(optional)</span></Label>
            <Textarea id="estimate-message" rows={4} placeholder="Please find attached our pricing." value={message} onChange={(event) => setMessage(event.target.value)} data-testid="input-send-message" />
          </div>
          <p className="text-xs text-muted-foreground">The estimate goes as a PDF attachment. Replies come to your company email.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={to.length === 0 || sending} onClick={() => onSend(to, message)} data-testid="button-send-estimate-confirm">
            {sending ? "Sending…" : `Send to ${to.length || "…"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function JobEstimate() {
  const { id } = useParams<{ id: string }>();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  // Each field stays undefined until edited, so the server can carry the title,
  // "Presented to" and show-total over from the last version, and keep its
  // date when nothing changed (a new version is dated today).
  const [title, setTitle] = useState<string | undefined>(undefined);
  const [date, setDate] = useState<string | undefined>(undefined);
  const [presentedTo, setPresentedTo] = useState<string | undefined>(undefined);
  const [showTotal, setShowTotal] = useState<boolean | undefined>(undefined);
  const [sendOpen, setSendOpen] = useState(false);

  const options: EstimateOptions = {
    today: localToday(),
    ...(date !== undefined ? { date } : {}),
    ...(title !== undefined ? { title: title.trim() } : {}),
    ...(presentedTo !== undefined ? { presentedTo } : {}),
    ...(showTotal !== undefined ? { showTotal } : {}),
  };
  const debounced = useDebounced(options);

  const { data: job } = useQuery<Job & { client: Client }>({ queryKey: ["/api/jobs", id], enabled: !!id });
  const preview = useQuery<Preview>({
    queryKey: ["/api/jobs", id, "estimate", "preview", debounced],
    queryFn: async () => (await apiRequest("POST", `/api/jobs/${id}/estimate/preview`, debounced)).json(),
    enabled: !!id,
    placeholderData: (previous) => previous,
  });
  const history = useQuery<EstimateSummary[]>({ queryKey: ["/api/jobs", id, "estimates"], enabled: !!id });
  // Once a version is accepted, the next step is billing it: a deposit if nothing's been invoiced yet.
  const safeguards = useQuery<JobSafeguards>({ queryKey: ["/api/jobs", id, "safeguards"], enabled: !!id });
  const jobInvoices = safeguards.data?.invoices ?? [];
  const doc = preview.data?.document;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "estimates"] });
    queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "estimate", "preview"] });
    queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "safeguards"] });
  };
  const save = async () => (await apiRequest("POST", `/api/jobs/${id}/estimates`, options)).json() as Promise<EstimateSummary>;

  const exportMutation = useMutation({
    mutationFn: async (format: "pdf" | "docx") => ({ saved: await save(), format }),
    onSuccess: ({ saved, format }) => {
      download(saved.id, format);
      refresh();
    },
    onError: (error: Error) => toast({ title: "Couldn't make the file", description: error.message, variant: "destructive" }),
  });

  const sendMutation = useMutation({
    mutationFn: async ({ to, message }: { to: string[]; message: string }) => {
      const saved = await save();
      return (await apiRequest("POST", `/api/estimates/${saved.id}/send`, { to, message: message.trim() || undefined })).json() as Promise<EstimateSummary>;
    },
    onSuccess: (sent) => {
      setSendOpen(false);
      refresh();
      toast({ title: "Estimate sent", description: `Version ${sent.version} went to ${sent.sentTo.join(", ")}.` });
    },
    onError: (error: Error) => toast({ title: "Couldn't send the estimate", description: error.message, variant: "destructive" }),
  });

  const acceptMutation = useMutation({
    mutationFn: async (estimateId: string) => (await apiRequest("POST", `/api/estimates/${estimateId}/accept`)).json() as Promise<EstimateSummary>,
    onSuccess: (accepted) => {
      refresh();
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      toast({ title: "Marked accepted", description: `Version ${accepted.version}. A quoted job is now scheduled. Next: create the deposit invoice.` });
    },
    onError: (error: Error) => toast({ title: "Couldn't mark it accepted", description: error.message, variant: "destructive" }),
  });

  const busy = exportMutation.isPending || sendMutation.isPending;
  const nextVersion = doc?.version ?? 1;

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto">
      <div className="flex items-center gap-4 mb-6">
        <Button variant="ghost" size="icon" onClick={() => setLocation(`/jobs/${id}/line-items`)} data-testid="button-back-to-pricing" aria-label="Back to pricing">
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-3xl font-semibold">Estimate</h1>
          <p className="text-muted-foreground mt-1 truncate">{job ? `${job.title} · ${job.client?.name ?? ""}` : " "}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
        <div className="min-w-0 order-2 lg:order-1">
          {doc ? <EstimatePreview doc={doc} /> : <Skeleton className="h-[480px] w-full" />}
          <p className="mt-3 text-center text-xs text-muted-foreground">
            Change the wording, order and prices on the <a className="underline" href={`/jobs/${id}/line-items`}>pricing page</a>.
          </p>
        </div>

        <div className="space-y-6 order-1 lg:order-2">
          <Card>
            <CardHeader className="pb-3"><CardTitle className="text-base">Details</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="estimate-title">Title</Label>
                <Input id="estimate-title" placeholder={job ? defaultEstimateTitle(job.title, nextVersion) : ""} value={title ?? doc?.title ?? ""} onChange={(event) => setTitle(event.target.value)} data-testid="input-estimate-title" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="estimate-date">Date</Label>
                <Input id="estimate-date" type="date" value={date ?? doc?.date ?? localToday()} onChange={(event) => event.target.value && setDate(event.target.value)} data-testid="input-estimate-date" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="estimate-presented-to">Presented to</Label>
                <Textarea id="estimate-presented-to" rows={3} value={presentedTo ?? doc?.presentedTo ?? ""} onChange={(event) => setPresentedTo(event.target.value)} placeholder="Names at the general contractor, company and address" data-testid="input-estimate-presented-to" />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={showTotal ?? doc?.showTotal ?? false} onCheckedChange={(checked) => setShowTotal(checked === true)} data-testid="checkbox-estimate-total" />
                Show a grand total
              </label>
              <p className="text-xs text-muted-foreground" data-testid="text-estimate-version">
                {preview.data?.savedAs
                  ? `Same as version ${preview.data.savedAs.version}. Downloading or sending uses that version; nothing new is saved.`
                  : nextVersion > 1
                    ? `Changed since version ${nextVersion - 1}. Downloading or sending saves version ${nextVersion}.`
                    : "Downloading or sending saves this as version 1."}
              </p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" disabled={busy || !doc} onClick={() => exportMutation.mutate("pdf")} data-testid="button-download-pdf">
                  <Download className="h-4 w-4 mr-2" />PDF
                </Button>
                <Button variant="outline" disabled={busy || !doc} onClick={() => exportMutation.mutate("docx")} data-testid="button-download-docx">
                  <FileText className="h-4 w-4 mr-2" />Word
                </Button>
              </div>
              <Button className="w-full" disabled={busy || !doc} onClick={() => setSendOpen(true)} data-testid="button-send-estimate">
                <Mail className="h-4 w-4 mr-2" />Send to client
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3"><CardTitle className="text-base">Versions</CardTitle></CardHeader>
            <CardContent>
              {history.isLoading ? <Skeleton className="h-16 w-full" /> :
                !history.data?.length ? <p className="text-sm text-muted-foreground">Nothing saved yet. Each download or send keeps a copy here.</p> :
                <ul className="space-y-3">
                  {history.data.map((row) => (
                    <li key={row.id} className="rounded-md border p-3 text-sm" data-testid={`estimate-version-${row.version}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">Version {row.version}</span>
                        {row.acceptedAt && <Badge variant="secondary" className="gap-1"><CheckCircle2 className="h-3 w-3" />Accepted</Badge>}
                      </div>
                      <p className="text-muted-foreground">{row.title} · {formatEstimateDate(row.date)}</p>
                      <p className="text-muted-foreground">{row.sentAt ? `Sent ${shortDate(row.sentAt)} to ${row.sentTo.join(", ")}` : "Not sent"}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => download(row.id, "pdf")} data-testid={`button-version-pdf-${row.version}`}>PDF</Button>
                        <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => download(row.id, "docx")} data-testid={`button-version-docx-${row.version}`}>Word</Button>
                        {!row.acceptedAt && (
                          <Button size="sm" variant="ghost" className="h-7 px-2" disabled={acceptMutation.isPending} onClick={() => acceptMutation.mutate(row.id)} data-testid={`button-accept-${row.version}`}>
                            Mark accepted
                          </Button>
                        )}
                      </div>
                      {row.acceptedAt && safeguards.isSuccess && (
                        jobInvoices.length === 0 ? (
                          <Button asChild size="sm" className="mt-2 w-full">
                            <Link href={`/invoices/new?jobId=${id}&stage=deposit`} data-testid={`button-deposit-invoice-${row.version}`}>
                              <Receipt className="h-4 w-4 mr-1.5" />Create deposit invoice
                            </Link>
                          </Button>
                        ) : (
                          <p className="mt-2 text-xs text-muted-foreground" data-testid={`text-invoiced-${row.version}`}>
                            Invoiced: {jobInvoices.map((invoice, index) => (
                              <span key={invoice.id}>{index > 0 && ", "}<Link href={`/invoices/${invoice.id}`} className="underline">{invoice.invoiceNumber}</Link></span>
                            ))}
                          </p>
                        )
                      )}
                    </li>
                  ))}
                </ul>}
            </CardContent>
          </Card>
        </div>
      </div>

      <SendDialog
        open={sendOpen}
        onOpenChange={setSendOpen}
        client={job?.client}
        sending={sendMutation.isPending}
        onSend={(to, message) => sendMutation.mutate({ to, message })}
      />
    </div>
  );
}
