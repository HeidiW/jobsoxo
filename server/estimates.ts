// Estimates: the job's pricing page written up for the client. The preview
// is built live from the job's lines; exporting or sending saves it as a
// numbered version (only when something changed since the last one), and
// the PDF and Word files are always built from a saved version, so what was
// downloaded or emailed can be shown again exactly.
import type { Express, Request } from "express";
import { z } from "zod";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { clients, estimates, jobs, lineItems, type Estimate } from "@shared/schema";
import { buildEstimateDocument, defaultEstimateTitle, estimateFileName, estimateOptionsSchema, sameEstimateContent, type EstimateDocument, type EstimateOptions } from "@shared/estimate";
import { dedupeEmails } from "@shared/client-emails";
import { businessDay } from "./business-time";
import { renderEstimateDocx, renderEstimatePdf } from "./estimate-files";
import { sendEstimateEmail } from "./email";

async function latestEstimate(jobId: string) {
  const [row] = await db.select().from(estimates).where(eq(estimates.jobId, jobId)).orderBy(desc(estimates.version)).limit(1);
  return row;
}

/** "MG and Company, 350 7th Ave, Suite 1205, New York, NY 10001" from the client record. */
function clientLine(client: { name: string; address: string | null; city: string | null; state: string | null; zipCode: string | null }) {
  const place = [client.city, [client.state, client.zipCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [client.name, client.address, place].filter(Boolean).join(", ");
}

/** A title someone chose (not the default "Pricing for…" the version would get anyway). */
function chosenTitle(previous: Estimate | undefined) {
  if (!previous) return undefined;
  const doc = previous.document;
  return doc.title !== defaultEstimateTitle(doc.project.name, previous.version) ? doc.title : undefined;
}

/**
 * The document as it would read now, for a given version number. Unless told
 * otherwise, a chosen title and "Presented to" carry over from the last
 * version; the date is the one given, else `fallbackDate`.
 */
async function draftDocument(jobId: string, options: EstimateOptions, version: number, previous: Estimate | undefined, fallbackDate: string) {
  const job = await storage.getJob(jobId);
  if (!job) return null;
  const [client, settings, lines] = await Promise.all([
    storage.getClient(job.clientId),
    storage.getSettings(),
    db.select().from(lineItems).where(and(eq(lineItems.jobId, jobId), isNull(lineItems.invoiceId))),
  ]);
  const presentedTo = options.presentedTo !== undefined ? options.presentedTo : previous?.document.presentedTo ?? (client ? clientLine(client) : null);
  const { today: _today, ...rest } = options;
  return buildEstimateDocument(
    {
      company: settings ? { name: settings.companyName, address: settings.companyAddress, phone: settings.companyPhone, email: settings.companyEmail } : null,
      job: { title: job.title, address: job.address },
      lines,
    },
    {
      ...rest,
      title: options.title !== undefined ? options.title : chosenTitle(previous),
      presentedTo,
      showTotal: options.showTotal ?? previous?.document.showTotal ?? false,
      date: options.date ?? fallbackDate,
      version,
    },
  );
}

/**
 * The document to save: the last version again if nothing changed (so a
 * re-download or re-send on a later day doesn't make a new version; its date
 * stays), otherwise the next one, dated today unless a date was chosen.
 */
async function documentToSave(jobId: string, options: EstimateOptions) {
  const today = options.today ?? businessDay();
  const previous = await latestEstimate(jobId);
  if (previous) {
    const again = await draftDocument(jobId, options, previous.version, previous, previous.document.date);
    if (again && sameEstimateContent(again, previous.document)) return { reuse: previous, document: again };
  }
  const document = await draftDocument(jobId, options, (previous?.version ?? 0) + 1, previous, today);
  return { reuse: null, document };
}

async function saveVersion(req: Request, jobId: string, options: EstimateOptions): Promise<Estimate | null> {
  const { reuse, document } = await documentToSave(jobId, options);
  if (!document) return null;
  if (reuse) return reuse;
  const userId = typeof req.session?.userId === "string" ? (await storage.getUser(req.session.userId))?.id ?? null : null;
  const [row] = await db.insert(estimates).values({ jobId, version: document.version, document, total: document.total.toFixed(2), createdBy: userId }).returning();
  return row;
}

const summary = (row: Estimate) => ({
  id: row.id, jobId: row.jobId, version: row.version, title: row.document.title, date: row.document.date,
  total: Number(row.total), totalHigh: row.document.totalHigh, showTotal: row.document.showTotal,
  sentAt: row.sentAt, sentTo: row.sentTo ?? [], acceptedAt: row.acceptedAt, createdAt: row.createdAt,
});

async function fileFor(row: Estimate, format: "pdf" | "docx") {
  const document: EstimateDocument = row.document;
  return format === "pdf"
    ? { body: renderEstimatePdf(document), type: "application/pdf", name: estimateFileName(document, "pdf") }
    : { body: await renderEstimateDocx(document), type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", name: estimateFileName(document, "docx") };
}

export interface PricingRow {
  jobId: string; title: string; status: string; clientName: string | null; address: string | null; createdAt: Date;
  lineCount: number; total: number; totalHigh: number | null;
  latest: { id: string; version: number; date: string; sentAt: Date | null; acceptedAt: Date | null } | null;
}

/** Every job with its priced total and where its estimate stands, for the Pricing page. */
export async function pricingOverview(): Promise<PricingRow[]> {
  const [jobRows, totals, latestRows] = await Promise.all([
    db.select({ id: jobs.id, title: jobs.title, status: jobs.status, address: jobs.address, createdAt: jobs.createdAt, clientName: clients.name })
      .from(jobs).leftJoin(clients, eq(clients.id, jobs.clientId)),
    db.select({
      jobId: lineItems.jobId,
      lineCount: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(${lineItems.amount}) filter (where ${lineItems.kind} = 'priced' and not coalesce(${lineItems.isChangeOrder}, false)), 0)`,
      totalHigh: sql<string>`coalesce(sum(coalesce(${lineItems.amountHigh}, ${lineItems.amount})) filter (where ${lineItems.kind} = 'priced' and not coalesce(${lineItems.isChangeOrder}, false)), 0)`,
    }).from(lineItems).where(isNull(lineItems.invoiceId)).groupBy(lineItems.jobId),
    db.selectDistinctOn([estimates.jobId]).from(estimates).orderBy(estimates.jobId, desc(estimates.version)),
  ]);
  const byJob = new Map(totals.map((row) => [row.jobId, row]));
  const latestByJob = new Map(latestRows.map((row) => [row.jobId, row]));
  return jobRows.map((job) => {
    const sums = byJob.get(job.id);
    const latest = latestByJob.get(job.id);
    const total = Number(sums?.total ?? 0);
    const high = Number(sums?.totalHigh ?? 0);
    return {
      jobId: job.id, title: job.title, status: job.status, clientName: job.clientName, address: job.address, createdAt: job.createdAt,
      lineCount: sums?.lineCount ?? 0, total, totalHigh: high > total ? high : null,
      latest: latest ? { id: latest.id, version: latest.version, date: latest.document.date, sentAt: latest.sentAt, acceptedAt: latest.acceptedAt } : null,
    };
  });
}

export function registerEstimateRoutes(app: Express) {
  app.get("/api/pricing", async (_req, res) => {
    try {
      res.json(await pricingOverview());
    } catch (error) {
      console.error("Pricing overview error:", error);
      res.status(500).json({ error: "Couldn't load pricing" });
    }
  });

  // The estimate as it would read now; nothing is saved.
  app.post("/api/jobs/:id/estimate/preview", async (req, res) => {
    try {
      const parsed = estimateOptionsSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
      const { reuse, document } = await documentToSave(req.params.id, parsed.data);
      if (!document) return res.status(404).json({ error: "Job not found" });
      res.json({ document, savedAs: reuse ? summary(reuse) : null });
    } catch (error) {
      console.error("Estimate preview error:", error);
      res.status(500).json({ error: "Couldn't build the estimate" });
    }
  });

  app.get("/api/jobs/:id/estimates", async (req, res) => {
    try {
      const rows = await db.select().from(estimates).where(eq(estimates.jobId, req.params.id)).orderBy(desc(estimates.version));
      res.json(rows.map(summary));
    } catch (error) {
      console.error("List estimates error:", error);
      res.status(500).json({ error: "Couldn't load past estimates" });
    }
  });

  // Saves the current estimate as a version (or returns the last one if nothing changed).
  app.post("/api/jobs/:id/estimates", async (req, res) => {
    try {
      const parsed = estimateOptionsSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
      const row = await saveVersion(req, req.params.id, parsed.data);
      if (!row) return res.status(404).json({ error: "Job not found" });
      res.status(201).json(summary(row));
    } catch (error) {
      console.error("Save estimate error:", error);
      res.status(500).json({ error: "Couldn't save the estimate" });
    }
  });

  app.get("/api/estimates/:id/file.:format(pdf|docx)", async (req, res) => {
    try {
      const [row] = await db.select().from(estimates).where(eq(estimates.id, req.params.id));
      if (!row) return res.status(404).json({ error: "Estimate not found" });
      const file = await fileFor(row, req.params.format as "pdf" | "docx");
      res.setHeader("Content-Type", file.type);
      res.setHeader("Content-Disposition", `attachment; filename="${file.name.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
      res.send(file.body);
    } catch (error) {
      console.error("Estimate file error:", error);
      res.status(500).json({ error: "Couldn't make the file" });
    }
  });

  app.post("/api/estimates/:id/send", async (req, res) => {
    try {
      const parsed = z.object({
        to: z.array(z.string().trim().email("Check the email addresses")).min(1, "Add at least one email address"),
        message: z.string().trim().max(5000).optional(),
      }).safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
      const [row] = await db.select().from(estimates).where(eq(estimates.id, req.params.id));
      if (!row) return res.status(404).json({ error: "Estimate not found" });
      if (!process.env.RESEND_API_KEY) return res.status(500).json({ error: "Email service is not configured" });
      const to = dedupeEmails(parsed.data.to);
      const pdf = await fileFor(row, "pdf");
      const result = await sendEstimateEmail({ document: row.document, to, message: parsed.data.message, pdf: { name: pdf.name, body: pdf.body as Buffer } }, { apiKey: process.env.RESEND_API_KEY, provider: "resend" });
      if (!result.success) return res.status(502).json({ error: result.error || "Failed to send email" });
      const [updated] = await db.update(estimates).set({ sentAt: new Date(), sentTo: to }).where(eq(estimates.id, row.id)).returning();
      res.json(summary(updated));
    } catch (error) {
      console.error("Send estimate error:", error);
      res.status(500).json({ error: "Couldn't send the estimate" });
    }
  });

  // The client said yes: the job moves from quoted to scheduled.
  app.post("/api/estimates/:id/accept", async (req, res) => {
    try {
      const [row] = await db.select().from(estimates).where(eq(estimates.id, req.params.id));
      if (!row) return res.status(404).json({ error: "Estimate not found" });
      const updated = await db.transaction(async (tx) => {
        const [accepted] = await tx.update(estimates).set({ acceptedAt: row.acceptedAt ?? new Date() }).where(eq(estimates.id, row.id)).returning();
        await tx.update(jobs).set({ status: "scheduled" }).where(and(eq(jobs.id, row.jobId), eq(jobs.status, "quoted")));
        return accepted;
      });
      res.json(summary(updated));
    } catch (error) {
      console.error("Accept estimate error:", error);
      res.status(500).json({ error: "Couldn't mark the estimate accepted" });
    }
  });
}
