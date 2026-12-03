// Safeguards against the mix-ups that are easy to make and expensive to undo:
// adding new work to a job whose price is already agreed (instead of a new
// job, e.g. "Phase 3" at the same building), starting a second job on top of
// an existing one, and invoicing the same job twice. Each check returns the
// specifics (which job, which invoice, why) so the person can decide; the
// routes refuse with 409 and a `code` until the request says it's intended.
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { db } from "./db";
import { clients, estimates, invoices, jobs, type Job } from "@shared/schema";
import { formatEstimateDate, formatEstimateMoney } from "@shared/estimate";

export type SafeguardCode = "pricing_agreed" | "duplicate_job_title" | "same_site_job" | "job_already_invoiced";

const JOB_STATUS_WORDS: Record<string, string> = { in_progress: "in progress", completed: "completed" };

/**
 * Why a job's pricing counts as agreed, in plain words; empty while it's still
 * open (quoted or scheduled, no accepted estimate, nothing invoiced). Changing
 * agreed pricing changes the contract, so it needs a deliberate yes.
 */
export async function pricingAgreedReasons(jobId: string): Promise<string[]> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job) return [];
  const [accepted] = await db.select({ version: estimates.version, acceptedAt: estimates.acceptedAt }).from(estimates)
    .where(and(eq(estimates.jobId, jobId), isNotNull(estimates.acceptedAt))).orderBy(desc(estimates.version)).limit(1);
  const billed = await db.select({ invoiceNumber: invoices.invoiceNumber, status: invoices.status }).from(invoices).where(eq(invoices.jobId, jobId));
  const sent = billed.filter((invoice) => invoice.status !== "draft");

  const reasons: string[] = [];
  if (accepted?.acceptedAt) reasons.push(`Estimate version ${accepted.version} was marked accepted on ${formatEstimateDate(accepted.acceptedAt.toISOString().slice(0, 10))}.`);
  if (JOB_STATUS_WORDS[job.status]) reasons.push(`The job is ${JOB_STATUS_WORDS[job.status]}.`);
  if (sent.length > 0) reasons.push(`${sent.length === 1 ? "Invoice" : "Invoices"} ${sent.map((invoice) => invoice.invoiceNumber).join(", ")} ${sent.length === 1 ? "has" : "have"} gone out for it.`);
  if (reasons.length > 0 && job.estimatedTotal && Number(job.estimatedTotal) > 0) reasons.push(`Its agreed total is ${formatEstimateMoney(Number(job.estimatedTotal))}.`);
  return reasons;
}

export function pricingAgreedMessage(job: Pick<Job, "title">, reasons: string[]) {
  return `The pricing for "${job.title}" is already agreed. ${reasons.join(" ")} If this is new work at the same site (another phase), start a new job for it. If it's extra work on this job, add it as a change order. Only change the agreed pricing if you mean to.`;
}

/** "2 Lexington Avenue, New York, NY" → "2 lexington ave": the street line, so suite/city differences don't hide a match. */
export function siteKey(address: string | null | undefined): string | null {
  const street = (address ?? "").split(",")[0].toLowerCase()
    .replace(/[.#]/g, " ")
    .replace(/\bavenue\b/g, "ave").replace(/\bstreet\b/g, "st").replace(/\broad\b/g, "rd").replace(/\bboulevard\b/g, "blvd")
    .replace(/\bplace\b/g, "pl").replace(/\bdrive\b/g, "dr").replace(/\bsquare\b/g, "sq").replace(/\blane\b/g, "ln")
    .replace(/\s+/g, " ").trim();
  return street || null;
}

const titleKey = (title: string) => title.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

export interface JobMatch { id: string; title: string; status: string; clientName: string | null; address: string | null; estimatedTotal: number | null }

/**
 * Existing jobs a new one may be confused with: the same client with the
 * same name (always refused: two jobs must be told apart), and any job at
 * the same street address (asked about: a new phase is fine, a duplicate isn't).
 */
export async function lookalikeJobs(candidate: { clientId: string; title: string; address?: string | null }, excludeId?: string) {
  const rows = await db.select({ job: jobs, clientName: clients.name }).from(jobs).leftJoin(clients, eq(clients.id, jobs.clientId));
  const site = siteKey(candidate.address);
  const name = titleKey(candidate.title);
  const toMatch = ({ job, clientName }: (typeof rows)[number]): JobMatch => ({
    id: job.id, title: job.title, status: job.status, clientName, address: job.address,
    estimatedTotal: job.estimatedTotal ? Number(job.estimatedTotal) : null,
  });
  const others = rows.filter(({ job }) => job.id !== excludeId);
  return {
    sameTitle: others.filter(({ job }) => job.clientId === candidate.clientId && titleKey(job.title) === name).map(toMatch),
    sameSite: site ? others.filter(({ job }) => siteKey(job.address) === site).map(toMatch) : [],
  };
}

export interface InvoiceMatch { id: string; invoiceNumber: string; status: string; total: number; stage: string; issueDate: Date }

/** Every invoice already made for a job, newest first. */
export async function jobInvoices(jobId: string): Promise<InvoiceMatch[]> {
  const rows = await db.select().from(invoices).where(eq(invoices.jobId, jobId)).orderBy(desc(invoices.issueDate));
  return rows.map((invoice) => ({
    id: invoice.id, invoiceNumber: invoice.invoiceNumber, status: invoice.status, total: Number(invoice.total),
    stage: invoice.stage, issueDate: invoice.issueDate,
  }));
}

export function alreadyInvoicedMessage(found: InvoiceMatch[]) {
  const list = found.map((invoice) => `${invoice.invoiceNumber} (${invoice.status === "draft" ? "draft" : invoice.status}, ${formatEstimateMoney(invoice.total)})`).join(", ");
  return `This job already has ${found.length === 1 ? "an invoice" : "invoices"}: ${list}. Another invoice for the whole job would bill the same work twice. To bill more of this job, use the next progress or final payment; for extra work, a change order; for separate work, a new job.`;
}
