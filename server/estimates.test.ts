import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { buildTestApp } from "./test-helpers";
import { storage } from "./storage";

describe("estimates", () => {
  let app: Express;
  let jobId: string;
  beforeAll(async () => { app = await buildTestApp(); });
  beforeEach(async () => {
    await storage.updateSettings({ companyName: "Conor Foy Painting", companyAddress: "416 Wilson Avenue, Brooklyn 11221" });
    const client = await storage.createClient({ name: "MG and Company", email: "pm@example.test", address: "350 7th Ave, Suite 1205", city: "New York", state: "NY", zipCode: "10001" } as never);
    const job = await storage.createJob({ clientId: client.id, title: "Nadia's", address: "555 Greenwich St NY 10014", status: "quoted" } as never);
    jobId = job.id;
    const lump = (description: string, amount: number, extra: Record<string, unknown> = {}) =>
      request(app).post("/api/line-items").send({ jobId, category: "other", description, quantity: 1, unit: "lump", rate: amount, amount, ...extra }).expect(201);
    await lump("Kitchen and BOH, Ben Moore HP pre catalysed", 7400, { section: "Paint", refs: "PT-1" });
    await lump("Are we covering the railings?", 0, { section: "Paint", kind: "note" });
    await lump("Limewash/plaster only", 49000, { section: "Plaster", refs: "SF-100" });
    await lump("Including taping and level 5", 61250, { section: "Plaster", kind: "alternate" });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("previews the job's pricing as an estimate without saving anything", async () => {
    const { document, savedAs } = (await request(app).post(`/api/jobs/${jobId}/estimate/preview`).send({ date: "2026-11-28" }).expect(200)).body;
    expect(savedAs).toBeNull();
    expect(document).toMatchObject({
      title: "Pricing for Nadia's", date: "2026-11-28", version: 1, showTotal: false, total: 56400,
      company: { name: "Conor Foy Painting" }, project: { name: "Nadia's", address: "555 Greenwich St NY 10014" },
      presentedTo: "MG and Company, 350 7th Ave, Suite 1205, New York, NY 10001",
    });
    expect(document.sections.map((section: { title: string }) => section.title)).toEqual(["Paint", "Plaster"]);
    expect(document.sections[1].lines[1]).toMatchObject({ kind: "alternate", amount: 61250 });
    expect((await request(app).get(`/api/jobs/${jobId}/estimates`).expect(200)).body).toEqual([]);
  });

  it("saves a version once, reuses it while nothing changes, and starts a revised one when the pricing changes", async () => {
    const first = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-12", presentedTo: "Hai Phung Tran at MG and Company" }).expect(201)).body;
    expect(first).toMatchObject({ version: 1, title: "Pricing for Nadia's", total: 56400 });
    const again = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-12" }).expect(201)).body;
    expect(again.id).toBe(first.id);

    await request(app).post("/api/line-items").send({ jobId, category: "other", description: "Wall covering", refs: "WC 100", section: "Wall covering", quantity: 1, unit: "lump", rate: 5600, amount: 5600 }).expect(201);
    const preview = (await request(app).post(`/api/jobs/${jobId}/estimate/preview`).send({ date: "2026-11-28" }).expect(200)).body;
    expect(preview.document).toMatchObject({ version: 2, title: "Revised pricing for Nadia's", presentedTo: "Hai Phung Tran at MG and Company", total: 62000 });
    const second = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-28" }).expect(201)).body;
    expect(second).toMatchObject({ version: 2, title: "Revised pricing for Nadia's" });
    const list = (await request(app).get(`/api/jobs/${jobId}/estimates`).expect(200)).body;
    expect(list.map((row: { version: number }) => row.version)).toEqual([2, 1]);
    // The first version still holds what it said then.
    expect(list[1].total).toBe(56400);
  });

  it("keeps a chosen title and the saved date: re-downloading later reuses the version, a real change dates the next one today", async () => {
    const first = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-12", title: "Pricing for Nadia's, phase 2" }).expect(201)).body;

    // Weeks later, nothing changed: same version, same date, same title.
    const later = (await request(app).post(`/api/jobs/${jobId}/estimate/preview`).send({ today: "2026-12-03" }).expect(200)).body;
    expect(later.savedAs?.id).toBe(first.id);
    expect(later.document).toMatchObject({ version: 1, date: "2026-11-12", title: "Pricing for Nadia's, phase 2" });
    expect((await request(app).post(`/api/jobs/${jobId}/estimates`).send({ today: "2026-12-03" }).expect(201)).body.id).toBe(first.id);

    // The pricing changes: version 2, dated today, still under the chosen title.
    await request(app).post("/api/line-items").send({ jobId, category: "other", description: "Wall covering", quantity: 1, unit: "lump", rate: 5600, amount: 5600 }).expect(201);
    const second = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ today: "2026-12-03" }).expect(201)).body;
    expect(second).toMatchObject({ version: 2, date: "2026-12-03", title: "Pricing for Nadia's, phase 2" });

    // Clearing the title goes back to the default for the version.
    const cleared = (await request(app).post(`/api/jobs/${jobId}/estimate/preview`).send({ today: "2026-12-03", title: "" }).expect(200)).body;
    expect(cleared.document.title).toBe("Revised pricing for Nadia's");
  });

  it("downloads a saved version as PDF and Word", async () => {
    const saved = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-28", showTotal: true }).expect(201)).body;
    const pdf = await request(app).get(`/api/estimates/${saved.id}/file.pdf`).buffer(true).parse((res, done) => { const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => done(null, Buffer.concat(chunks))); }).expect(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toContain("Pricing for Nadia's November 28th, 2026.pdf");
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    const docx = await request(app).get(`/api/estimates/${saved.id}/file.docx`).buffer(true).parse((res, done) => { const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => done(null, Buffer.concat(chunks))); }).expect(200);
    expect(docx.headers["content-type"]).toContain("wordprocessingml");
    expect((docx.body as Buffer).subarray(0, 2).toString()).toBe("PK");
    await request(app).get(`/api/estimates/${saved.id}/file.txt`).expect(404);
  });

  it("emails the PDF to the addresses given and records when and to whom", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const sends: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://api.resend.com/emails" && init?.method === "POST") {
        sends.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
      }
      return new Response("not mocked", { status: 500 });
    }));
    const saved = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-28" }).expect(201)).body;
    await request(app).post(`/api/estimates/${saved.id}/send`).send({ to: ["not-an-email"] }).expect(400);
    const sent = (await request(app).post(`/api/estimates/${saved.id}/send`).send({ to: ["pm@example.test", "PM@example.test", "kevin@example.test"], message: "Hi Hai,\n\nRevised numbers attached." }).expect(200)).body;
    expect(sent.sentTo).toEqual(["pm@example.test", "kevin@example.test"]);
    expect(sent.sentAt).toBeTruthy();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ to: ["pm@example.test", "kevin@example.test"], subject: "Pricing for Nadia's, November 28th, 2026 | Conor Foy Painting" });
    const attachments = sends[0].attachments as Array<{ filename: string; content: string }>;
    expect(attachments[0].filename).toBe("Pricing for Nadia's November 28th, 2026.pdf");
    expect(Buffer.from(attachments[0].content, "base64").subarray(0, 5).toString()).toBe("%PDF-");
    expect(String(sends[0].html)).toContain("Revised numbers attached.");
  });

  it("marks a version accepted and moves a quoted job to scheduled", async () => {
    const saved = (await request(app).post(`/api/jobs/${jobId}/estimates`).send({ date: "2026-11-28" }).expect(201)).body;
    const accepted = (await request(app).post(`/api/estimates/${saved.id}/accept`).expect(200)).body;
    expect(accepted.acceptedAt).toBeTruthy();
    expect((await storage.getJob(jobId))!.status).toBe("scheduled");
  });
});

describe("pricing overview", () => {
  let app: Express;
  beforeAll(async () => { app = await buildTestApp(); });

  it("totals each job's priced lines and shows its latest estimate", async () => {
    const client = await storage.createClient({ name: "Overview Co", email: "o@example.test" } as never);
    const job = await storage.createJob({ clientId: client.id, title: "Overview job", status: "quoted" } as never);
    const empty = await storage.createJob({ clientId: client.id, title: "Empty job", status: "quoted" } as never);
    const lump = (description: string, amount: number, extra: Record<string, unknown> = {}) =>
      request(app).post("/api/line-items").send({ jobId: job.id, category: "other", description, quantity: 1, unit: "lump", rate: amount, amount, ...extra }).expect(201);
    await lump("Walls", 15000);
    await lump("Mural", 6000, { amountHigh: 8000 });
    await lump("Alternate cove", 3100, { kind: "alternate" });
    await lump("Ask about railings", 0, { kind: "note" });
    await request(app).post(`/api/jobs/${job.id}/estimates`).send({ date: "2026-11-12" }).expect(201);
    await lump("Ceiling", 1000);
    const v2 = (await request(app).post(`/api/jobs/${job.id}/estimates`).send({ date: "2026-11-28" }).expect(201)).body;

    const overview = (await request(app).get("/api/pricing").expect(200)).body as Array<{ jobId: string }>;
    expect(overview.find((row) => row.jobId === job.id)).toMatchObject({
      title: "Overview job", clientName: "Overview Co", status: "quoted", lineCount: 5, total: 22000, totalHigh: 24000,
      latest: { id: v2.id, version: 2, date: "2026-11-28", sentAt: null, acceptedAt: null },
    });
    expect(overview.find((row) => row.jobId === empty.id)).toMatchObject({ lineCount: 0, total: 0, totalHigh: null, latest: null });
  });
});
