import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { buildTestApp, buildAdminTestApp } from "./test-helpers";
import { storage } from "./storage";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { gustoPayrollRuns } from "@shared/schema";

describe("Set up your business checklist", () => {
  let app: Express;
  let admin: Express;
  beforeAll(async () => { app = await buildTestApp(); admin = await buildAdminTestApp(); });

  it("derives each step from what exists and marks the whole thing complete only when all are done", async () => {
    const before = (await request(app).get("/api/setup/status").expect(200)).body;
    expect(before).toMatchObject({ dismissed: false, complete: false });
    expect(before.clients).toBeTypeOf("number");

    await storage.updateSettings({ companyName: "Conor Foy Plaster", companyEmail: "office@example.test", companyPhone: "", companyAddress: null });
    expect((await request(app).get("/api/setup/status").expect(200)).body.companyDetails).toBe(false);
    await storage.updateSettings({ companyPhone: "(347) 555-0100", companyAddress: "416 Wilson Ave, Brooklyn, NY 11221", taxRate: "0", invoicePrefix: "CFP", invoiceTerms: "Due within 30 days." });
    const client = await storage.createClient({ name: "Setup Client", email: "setup@example.test" } as never);
    const job = await storage.createJob({ clientId: client.id, title: "Setup job", status: "quoted" } as never);
    const mid = (await request(app).get("/api/setup/status").expect(200)).body;
    expect(mid.companyDetails).toBe(true);
    expect(mid.clients).toBeGreaterThan(0);
    expect(mid.ready).toBe(true);
    expect(mid.jobs).toBeGreaterThan(0);

    // Start from a business with only a client and a job, then walk the rest of the workflow.
    await db.execute(sql`delete from estimates`);
    await db.execute(sql`delete from invoices`);
    await db.execute(sql`delete from gusto_payroll_runs`);
    const step = async () => (await request(app).get("/api/setup/status").expect(200)).body;
    expect(await step()).toMatchObject({ estimates: 0, invoices: 0, payrollRuns: 0, gmailConnected: false, complete: false });

    await request(app).post(`/api/jobs/${job.id}/estimates`).send({ date: "2026-12-03" }).expect(201);
    await storage.createInvoice({ clientId: client.id, jobId: job.id, invoiceNumber: `SETUP-${Date.now()}`, status: "draft", issueDate: new Date(), dueDate: new Date(), subtotal: "0", taxRate: "0", taxAmount: "0", total: "0", amountPaid: "0", balance: "0" } as never);
    await storage.createEmployee({ name: "Setup Painter", dayRate: "240" } as never);
    expect(await step()).toMatchObject({ estimates: 1, invoices: 1, complete: false });

    // A payroll run counts once Gusto took it, not while it's a draft.
    const owner = await storage.createUser({ username: `setup-${Date.now()}@example.test`, password: "x", isAdmin: true } as never);
    const run = { userId: owner.id, periodStart: "2026-11-16", periodEnd: "2026-11-29", payDate: "2026-12-04" };
    await db.insert(gustoPayrollRuns).values({ ...run, status: "draft", idempotencyKey: `setup-draft-${owner.id}` });
    expect((await step()).payrollRuns).toBe(0);
    await db.insert(gustoPayrollRuns).values({ ...run, status: "submitted", idempotencyKey: `setup-submitted-${owner.id}` });
    expect(await step()).toMatchObject({ payrollRuns: 1, complete: true });
  });

  it("lets an admin hide the checklist for everyone, and nobody else", async () => {
    await request(app).post("/api/setup/dismiss").expect(403);
    const dismissed = (await request(admin).post("/api/setup/dismiss").expect(200)).body;
    expect(dismissed.dismissed).toBe(true);
    expect((await request(app).get("/api/setup/status")).body.dismissed).toBe(true);
  });
});
