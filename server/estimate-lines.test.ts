import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { buildTestApp } from "./test-helpers";
import { storage } from "./storage";
import { jobBilling } from "./invoice-billing";

describe("estimate lines on a job", () => {
  let app: Express;
  beforeAll(async () => { app = await buildTestApp(); });

  async function job() {
    const client = await storage.createClient({ name: "MG and Company", email: "pm@example.test" } as never);
    return storage.createJob({ clientId: client.id, title: "Nadia's", status: "quoted" } as never);
  }
  const lump = (jobId: string, description: string, amount: number, extra: Record<string, unknown> = {}) =>
    request(app).post("/api/line-items").send({ jobId, category: "other", description, quantity: 1, unit: "lump", rate: amount, amount, ...extra });

  it("takes lump sums, ranges, alternates, included lines and notes, and keeps them in the order entered", async () => {
    const { id } = await job();
    await lump(id, "Kitchen and BOH paint", 7400, { section: "Paint", refs: "PT-1" }).expect(201);
    await lump(id, "Ceiling mural", 6000, { amountHigh: 8000, refs: "PDR" }).expect(201);
    await lump(id, "Dropped ceiling at bar", 0, { kind: "included", refs: "PT 101" }).expect(201);
    await lump(id, "Are we covering the railings?", 0, { kind: "note" }).expect(201);
    await lump(id, "Including taping and level 5", 61250, { kind: "alternate" }).expect(201);

    const items = (await request(app).get(`/api/jobs/${id}/line-items`).expect(200)).body;
    expect(items.map((item: { description: string }) => item.description)).toEqual([
      "Kitchen and BOH paint", "Ceiling mural", "Dropped ceiling at bar", "Are we covering the railings?", "Including taping and level 5",
    ]);
    expect(items[1]).toMatchObject({ kind: "priced", amount: "6000.00", amountHigh: "8000.00" });

    // The contract counts priced lines (low end of a range) and lists included scope; alternates and notes stay out.
    const billing = await jobBilling(id);
    expect(billing.contractTotal).toBe(13400);
    expect(billing.scope.map((line) => line.description)).toEqual(["Kitchen and BOH paint", "Ceiling mural", "Dropped ceiling at bar"]);
  });

  it("refuses a priced line with no price, a range that doesn't go up, and a range on a note", async () => {
    const { id } = await job();
    expect((await lump(id, "Walls", 0).expect(400)).body.details.amount[0]).toContain("greater than zero");
    expect((await lump(id, "Walls", 5000, { amountHigh: 4000 }).expect(400)).body.details.amountHigh[0]).toContain("more than the amount");
    expect((await lump(id, "Ask about railings", 0, { kind: "note", amountHigh: 100 }).expect(400)).body.details.amountHigh[0]).toContain("price range");
  });

  it("saves a new order, and refuses one that doesn't match the job's lines", async () => {
    const { id } = await job();
    const a = (await lump(id, "A", 100).expect(201)).body;
    const b = (await lump(id, "B", 200).expect(201)).body;
    const c = (await lump(id, "C", 300).expect(201)).body;
    const reordered = (await request(app).put(`/api/jobs/${id}/line-items/order`).send({ ids: [c.id, a.id, b.id] }).expect(200)).body;
    expect(reordered.map((item: { description: string }) => item.description)).toEqual(["C", "A", "B"]);
    await request(app).put(`/api/jobs/${id}/line-items/order`).send({ ids: [c.id, a.id] }).expect(409);
    // A line added afterwards goes to the end.
    await lump(id, "D", 400).expect(201);
    expect((await request(app).get(`/api/jobs/${id}/line-items`).expect(200)).body.map((item: { description: string }) => item.description)).toEqual(["C", "A", "B", "D"]);
  });
});
