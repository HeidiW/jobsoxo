import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { sql } from "drizzle-orm";
import { buildAdminTestApp } from "./test-helpers";
import { db } from "./db";
import { storage } from "./storage";
import { openDuringSetup, overrideSetupGateForTests } from "./setup";

const company = {
  companyName: "Northstar Finish Co", companyEmail: "office@example.test", companyPhone: "(212) 555-0100",
  companyAddress: "18 Orchard Street, New York, NY 10002", taxRate: "0", invoiceTerms: "Due within 30 days.",
};

describe("first-run lock on the API", () => {
  let app: Express;
  beforeAll(async () => { app = await buildAdminTestApp(); });
  beforeEach(async () => {
    overrideSetupGateForTests(null);
    // A brand-new business: no company details, no clients (rolled back after each test).
    await db.execute(sql`truncate table clients cascade`);
    await storage.updateSettings({ companyName: null, companyEmail: null, companyPhone: null, companyAddress: null, invoiceTerms: null });
    await db.execute(sql`update settings set setup_completed_at = null`);
  });
  afterAll(() => overrideSetupGateForTests(true));

  it("refuses everything but the welcome screen's needs until setup is finished", async () => {
    const refused = await request(app).get("/api/jobs").expect(423);
    expect(refused.body).toMatchObject({ code: "setup_required" });
    await request(app).get("/api/invoices").expect(423);
    await request(app).post("/api/jobs").send({ title: "Too early" }).expect(423);

    expect((await request(app).get("/api/setup/status").expect(200)).body).toMatchObject({ companyDetails: false, ready: false });
    await request(app).get("/api/settings").expect(200);
    await request(app).get("/api/auth/me").expect(200);

    // Step 1, then the app is still locked until there's a client.
    await request(app).patch("/api/settings").send(company).expect(200);
    await request(app).get("/api/jobs").expect(423);
    expect((await request(app).get("/api/setup/status")).body).toMatchObject({ companyDetails: true, ready: false });

    // Step 2 opens everything.
    await request(app).post("/api/clients").send({ name: "Sample Client Co" }).expect(201);
    await request(app).get("/api/jobs").expect(200);
    expect((await request(app).get("/api/setup/status")).body.ready).toBe(true);
    const [row] = (await db.execute(sql`select setup_completed_at from settings limit 1`)).rows as Array<{ setup_completed_at: Date | null }>;
    expect(row.setup_completed_at).toBeTruthy();
  });

  it("stays open once setup was finished, even if the last client is deleted", async () => {
    await request(app).patch("/api/settings").send(company).expect(200);
    await request(app).post("/api/clients").send({ name: "Sample Client Co" }).expect(201);
    await request(app).get("/api/jobs").expect(200);

    await db.execute(sql`truncate table clients cascade`);
    overrideSetupGateForTests(null); // forget the in-process memo: the stamp alone must keep it open
    await request(app).get("/api/jobs").expect(200);
    expect((await request(app).get("/api/setup/status")).body).toMatchObject({ clients: 0, ready: true });
  });

  it("doesn't let the stamp be set or cleared through Settings", async () => {
    await request(app).patch("/api/settings").send({ ...company, setupCompletedAt: new Date().toISOString() }).expect(200);
    await request(app).get("/api/jobs").expect(423);
  });

  it("leaves provider webhooks alone", async () => {
    const res = await request(app).post("/api/webhooks/resend").send({});
    expect(res.status).not.toBe(423);
  });

  it("lists exactly what's open during setup", () => {
    expect(openDuringSetup("POST", "/auth/login")).toBe(true);
    expect(openDuringSetup("POST", "/clients")).toBe(true);
    expect(openDuringSetup("GET", "/address-suggestions")).toBe(true);
    expect(openDuringSetup("DELETE", "/clients/c1")).toBe(false);
    expect(openDuringSetup("PATCH", "/clients/c1")).toBe(false);
    expect(openDuringSetup("POST", "/settings/logo")).toBe(false);
    expect(openDuringSetup("GET", "/inbox/tasks")).toBe(false);
  });
});
