import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { buildTestApp } from "./test-helpers";
import { storage } from "./storage";
import { siteKey } from "./safeguards";

const lump = (jobId: string, description: string, amount: number, extra: Record<string, unknown> = {}) =>
  ({ jobId, category: "other", description, quantity: 1, unit: "lump", rate: amount, amount, ...extra });
const invoiceFor = (clientId: string, jobId: string, extra: Record<string, unknown> = {}) => ({
  clientId, jobId, taxRate: "0", dueDate: new Date("2026-12-31").toISOString(),
  lineItems: [{ category: "labor", description: "Painting", quantity: 1, unit: "lump", rate: 1000 }], ...extra,
});

describe("safeguards", () => {
  let app: Express;
  let clientId: string;
  beforeAll(async () => { app = await buildTestApp(); });
  const newClient = async () => (await storage.createClient({ name: `MG and Company ${Math.random()}`, email: "pm@example.test" } as never)).id;

  it("stops new pricing landing on a job whose price is agreed, and points to a new job or a change order", async () => {
    clientId = await newClient();
    // Phase 1 is under way at an agreed $129,000.
    const phase1 = await storage.createJob({ clientId, title: "Gramercy Rose and Jade Bars", address: "2 Lexington Ave, New York, NY 10010", status: "in_progress", estimatedTotal: "129000.00" } as never);

    const refused = await request(app).post("/api/line-items").send(lump(phase1.id, "Painted GWB", 15000)).expect(409);
    expect(refused.body).toMatchObject({ code: "pricing_agreed", job: { id: phase1.id, title: "Gramercy Rose and Jade Bars" } });
    expect(refused.body.reasons).toEqual(["The job is in progress.", "Its agreed total is $129,000."]);
    expect(refused.body.error).toContain("start a new job for it");
    expect(await storage.getLineItems(phase1.id)).toHaveLength(0);

    // Extra work on the same job goes in as a change order without a fuss.
    await request(app).post("/api/line-items").send(lump(phase1.id, "Extra coat in bar", 900, { isChangeOrder: true, changeOrderReason: "Client asked" })).expect(201);
    // Changing the agreed pricing on purpose still works.
    await request(app).post("/api/line-items").send({ ...lump(phase1.id, "Agreed add", 500), confirmAgreedChange: true }).expect(201);

    // A quoted job is still open for pricing.
    const phase3 = await storage.createJob({ clientId, title: "Gramercy Phase 3", address: "2 Lexington Ave", status: "quoted" } as never);
    const line = (await request(app).post("/api/line-items").send(lump(phase3.id, "Painted GWB", 15000)).expect(201)).body;

    // Moving its lines onto the agreed job counts as changing that job's pricing.
    expect((await request(app).patch(`/api/line-items/${line.id}`).send({ jobId: phase1.id }).expect(409)).body.job.id).toBe(phase1.id);
  });

  it("treats an accepted estimate as agreed pricing: edits and deletes ask first, work status doesn't", async () => {
    const owner = await newClient();
    const job = await storage.createJob({ clientId: owner, title: "Nadia's", status: "quoted" } as never);
    const line = (await request(app).post("/api/line-items").send(lump(job.id, "Kitchen", 7400)).expect(201)).body;
    const saved = (await request(app).post(`/api/jobs/${job.id}/estimates`).send({ date: "2026-11-28" }).expect(201)).body;
    await request(app).post(`/api/estimates/${saved.id}/accept`).expect(200);

    const refused = (await request(app).patch(`/api/line-items/${line.id}`).send({ amount: 8000, rate: 8000 }).expect(409)).body;
    expect(refused.reasons[0]).toMatch(/^Estimate version 1 was marked accepted on /);
    await request(app).patch(`/api/line-items/${line.id}`).send({ status: "completed" }).expect(200);
    await request(app).patch(`/api/line-items/${line.id}`).send({ section: "Kitchen and BOH" }).expect(200);
    await request(app).delete(`/api/line-items/${line.id}`).expect(409);
    await request(app).delete(`/api/line-items/${line.id}?confirmAgreedChange=1`).expect(204);

    const checks = (await request(app).get(`/api/jobs/${job.id}/safeguards`).expect(200)).body;
    expect(checks.pricingAgreed[0]).toMatch(/accepted/);
    expect(checks.invoices).toEqual([]);
  });

  it("won't make two jobs with the same name for a client, and asks before a second job at the same address", async () => {
    const owner = await newClient();
    const base = { clientId: owner, status: "quoted" };
    await request(app).post("/api/jobs").send({ ...base, title: "Gramercy Rose and Jade Bars", address: "2 Lexington Ave, New York, NY 10010" }).expect(201);

    const sameName = (await request(app).post("/api/jobs").send({ ...base, title: "gramercy rose & jade bars", address: "9 Other St", confirmSeparateWork: true }).expect(409)).body;
    expect(sameName.code).toBe("duplicate_job_title");
    expect(sameName.details.title[0]).toContain("already has a job with this name");

    const sameSite = (await request(app).post("/api/jobs").send({ ...base, title: "Gramercy Phase 3", address: "2 Lexington Avenue, New York" }).expect(409)).body;
    expect(sameSite).toMatchObject({ code: "same_site_job", jobs: [{ title: "Gramercy Rose and Jade Bars" }] });
    const phase3 = (await request(app).post("/api/jobs").send({ ...base, title: "Gramercy Phase 3", address: "2 Lexington Avenue, New York", confirmSeparateWork: true }).expect(201)).body;

    // Renaming into a clash is refused too.
    expect((await request(app).patch(`/api/jobs/${phase3.id}`).send({ title: "Gramercy Rose and Jade Bars" }).expect(409)).body.code).toBe("duplicate_job_title");
    await request(app).patch(`/api/jobs/${phase3.id}`).send({ title: "Gramercy Park Hotel, Phase 3" }).expect(200);
    // A job with no address never trips the same-site check.
    await request(app).post("/api/jobs").send({ ...base, title: "No address yet" }).expect(201);
  });

  it("asks before a second whole-job invoice, listing what the job already has", async () => {
    const owner = await newClient();
    const job = await storage.createJob({ clientId: owner, title: "Invoice twice", status: "scheduled" } as never);
    const first = (await request(app).post("/api/invoices").send(invoiceFor(owner, job.id)).expect(201)).body;

    const refused = (await request(app).post("/api/invoices").send(invoiceFor(owner, job.id)).expect(409)).body;
    expect(refused).toMatchObject({ code: "job_already_invoiced", invoices: [{ id: first.id, invoiceNumber: first.invoiceNumber, status: "draft", total: 1000 }] });
    expect(refused.error).toContain(`${first.invoiceNumber} (draft, $1,000)`);

    await request(app).post("/api/invoices").send(invoiceFor(owner, job.id, { confirmAlreadyInvoiced: true })).expect(201);
    // An invoice with no job isn't checked against anything.
    await request(app).post("/api/invoices").send(invoiceFor(owner, null as never)).expect(201);
  });
});

describe("siteKey", () => {
  it("compares street lines, ignoring case, suite/city and common abbreviations", () => {
    expect(siteKey("2 Lexington Ave, New York, NY 10010")).toBe("2 lexington ave");
    expect(siteKey("2 Lexington Avenue")).toBe("2 lexington ave");
    expect(siteKey("350 7th Ave., Suite 1205")).toBe("350 7th ave");
    expect(siteKey("  ")).toBeNull();
    expect(siteKey(null)).toBeNull();
  });
});
