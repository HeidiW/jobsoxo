// An estimate is the job's pricing written up the way a painting contractor
// sends it to a general contractor: letterhead, date, project, then each
// scope item as spec code, description and a lump-sum price (or a range),
// grouped in sections, with alternates priced separately, plain notes for
// questions and exclusions, and "Presented to" at the foot. The same
// document drives the on-screen preview, the PDF and the Word file, and a
// copy is kept for every version sent, so what the client received is
// always on record.
import { z } from "zod";

// How a job line reads on an estimate: priced counts toward the job total;
// included is scope covered by another price; alternate is offered at its
// own price but not counted; note is text only (a question or exclusion).
export const LINE_ITEM_KINDS = ["priced", "included", "alternate", "note"] as const;
export type LineItemKind = (typeof LINE_ITEM_KINDS)[number];
/** Kinds whose amount counts toward the job's total. */
export const countsTowardTotal = (kind: string | null | undefined) => (kind ?? "priced") === "priced";

const ESTIMATE_LINE_KINDS = LINE_ITEM_KINDS;
export type EstimateLineKind = LineItemKind;

export interface EstimateLine {
  kind: EstimateLineKind;
  code: string | null;
  description: string;
  /** Null for included lines and notes. */
  amount: number | null;
  amountHigh: number | null;
}

export interface EstimateSection {
  title: string | null;
  lines: EstimateLine[];
}

export interface EstimateDocument {
  title: string;
  /** Calendar day, YYYY-MM-DD. */
  date: string;
  version: number;
  company: { name: string; address: string | null; phone: string | null; email: string | null };
  project: { name: string; address: string | null };
  sections: EstimateSection[];
  showTotal: boolean;
  /** Priced lines only; alternates, included lines and notes are not added. */
  total: number;
  /** Set when any priced line is a range. */
  totalHigh: number | null;
  presentedTo: string | null;
}

export const estimateOptionsSchema = z.object({
  title: z.string().trim().max(200).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date").optional(),
  presentedTo: z.string().trim().max(1000).nullable().optional(),
  showTotal: z.boolean().optional(),
  /** The browser's local today, used when a new version needs a date and none was chosen. */
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type EstimateOptions = z.infer<typeof estimateOptionsSchema>;

export interface EstimateSource {
  company: { name?: string | null; address?: string | null; phone?: string | null; email?: string | null } | null | undefined;
  job: { title: string; address: string | null };
  lines: Array<{ kind?: string | null; section?: string | null; refs?: string | null; description: string; amount: string | number; amountHigh?: string | number | null; isChangeOrder?: boolean | null; sortOrder?: number | null }>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const asKind = (kind: string | null | undefined): EstimateLineKind =>
  (ESTIMATE_LINE_KINDS as readonly string[]).includes(kind ?? "") ? (kind as EstimateLineKind) : "priced";
const clean = (text: string | null | undefined) => (text ?? "").trim() || null;

export function defaultEstimateTitle(jobTitle: string, version: number) {
  return `${version > 1 ? "Revised pricing" : "Pricing"} for ${jobTitle}`;
}

/** Builds the document from the job's own line items, in their saved order. Change orders aren't part of an estimate. */
export function buildEstimateDocument(source: EstimateSource, options: Required<Pick<EstimateOptions, "date">> & Omit<EstimateOptions, "today"> & { version: number }): EstimateDocument {
  const ordered = source.lines
    .filter((line) => !line.isChangeOrder)
    .map((line, index) => ({ line, index }))
    .sort((a, b) => (a.line.sortOrder ?? 0) - (b.line.sortOrder ?? 0) || a.index - b.index)
    .map(({ line }) => line);

  const sections: EstimateSection[] = [];
  for (const line of ordered) {
    const kind = asKind(line.kind);
    const title = clean(line.section);
    let section = sections[sections.length - 1];
    if (!section || section.title !== title) {
      section = { title, lines: [] };
      sections.push(section);
    }
    const priced = kind === "priced" || kind === "alternate";
    const amount = priced ? round2(Number(line.amount) || 0) : null;
    const high = priced && line.amountHigh != null && line.amountHigh !== "" ? round2(Number(line.amountHigh)) : null;
    section.lines.push({ kind, code: clean(line.refs), description: line.description.trim(), amount, amountHigh: high !== null && amount !== null && high > amount ? high : null });
  }

  const counted = sections.flatMap((section) => section.lines).filter((line) => line.kind === "priced");
  const total = round2(counted.reduce((sum, line) => sum + (line.amount ?? 0), 0));
  const hasRange = counted.some((line) => line.amountHigh !== null);
  const totalHigh = hasRange ? round2(counted.reduce((sum, line) => sum + (line.amountHigh ?? line.amount ?? 0), 0)) : null;

  return {
    title: clean(options.title) ?? defaultEstimateTitle(source.job.title, options.version),
    date: options.date,
    version: options.version,
    company: {
      name: clean(source.company?.name) ?? "Your Painting Company",
      address: clean(source.company?.address),
      phone: clean(source.company?.phone),
      email: clean(source.company?.email),
    },
    project: { name: source.job.title, address: clean(source.job.address) },
    sections,
    showTotal: options.showTotal ?? false,
    total,
    totalHigh,
    presentedTo: clean(options.presentedTo),
  };
}

/** JSON with object keys sorted, so a document read back from jsonb (which reorders keys) compares equal. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** True when two documents would read the same to the client (ignores the version number). */
export function sameEstimateContent(a: EstimateDocument, b: EstimateDocument) {
  return stableJson({ ...a, version: 0 }) === stableJson({ ...b, version: 0 });
}

// ── Wording shared by the preview, PDF and Word file ─────────────────────────

const ORDINAL: Record<string, string> = { one: "st", two: "nd", few: "rd", other: "th" };
const ordinalRules = new Intl.PluralRules("en-US", { type: "ordinal" });

/** "November 28th, 2026", from a YYYY-MM-DD calendar day. */
export function formatEstimateDate(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  return `${monthName} ${date}${ORDINAL[ordinalRules.select(date)]}, ${year}`;
}

/** "$15,000" for whole dollars, "$1,234.56" otherwise. */
export function formatEstimateMoney(amount: number) {
  const whole = Number.isInteger(amount);
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

export function formatEstimatePrice(amount: number | null, amountHigh: number | null) {
  if (amount === null) return null;
  return amountHigh !== null ? `${formatEstimateMoney(amount)} – ${formatEstimateMoney(amountHigh)}` : formatEstimateMoney(amount);
}

/** One line as it reads on the page: label (code + description) and price, split so layouts can align the price. */
export function estimateLineParts(line: EstimateLine) {
  const label = [line.kind === "alternate" ? "ALTERNATE:" : null, line.code, line.description].filter(Boolean).join(" ");
  return { label, price: formatEstimatePrice(line.amount, line.amountHigh) };
}

/** The line under the title: the site address, led by the job name only when the title doesn't already say it. */
export function estimateProjectLine(doc: EstimateDocument) {
  const named = doc.title.toLowerCase().includes(doc.project.name.trim().toLowerCase());
  return [named ? null : doc.project.name, doc.project.address].filter(Boolean).join(" · ") || null;
}

export function estimateTotalText(doc: EstimateDocument) {
  return formatEstimatePrice(doc.total, doc.totalHigh) ?? formatEstimateMoney(0);
}

export function estimateFileName(doc: EstimateDocument, extension: "pdf" | "docx") {
  const base = `${doc.title} ${formatEstimateDate(doc.date)}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  return `${base}.${extension}`;
}
