import { describe, it, expect } from "vitest";
import { buildEstimateDocument, estimateLineParts, estimateProjectLine, formatEstimateDate, formatEstimateMoney, sameEstimateContent } from "@shared/estimate";

const source = {
  company: { name: "Conor Foy Painting", address: "416 Wilson Avenue, Brooklyn 11221" },
  job: { title: "Gramercy Park Hotel", address: "2 Lexington Ave, NY NY 10010" },
  lines: [
    { refs: "P-02", description: "Lacquer and gilding on fluted trim", amount: "6300.00", sortOrder: 2 },
    { refs: "P-01", description: "Painted GWB, primer and 2 coats finish", amount: "15000.00", sortOrder: 1 },
    { refs: "PDR", description: "Ceiling mural 170 sq ft, depending on detail", amount: "6000.00", amountHigh: "8000.00", sortOrder: 3 },
    { description: "Run in place plaster cove", amount: "3100.00", kind: "alternate", sortOrder: 4 },
    { description: "Extra paint", amount: "500.00", isChangeOrder: true, sortOrder: 5 },
  ],
};

describe("estimate document", () => {
  it("lists lines in saved order, leaves change orders off, and totals priced lines with the range", () => {
    const doc = buildEstimateDocument(source, { date: "2026-11-12", version: 1 });
    expect(doc.title).toBe("Pricing for Gramercy Park Hotel");
    expect(doc.sections).toHaveLength(1);
    expect(doc.sections[0].lines.map((line) => line.code)).toEqual(["P-01", "P-02", "PDR", null]);
    expect(doc).toMatchObject({ total: 27300, totalHigh: 29300, showTotal: false });
  });

  it("writes dates and prices the way the contractor does", () => {
    expect(formatEstimateDate("2026-11-28")).toBe("November 28th, 2026");
    expect(formatEstimateDate("2026-01-01")).toBe("January 1st, 2026");
    expect(formatEstimateDate("2026-03-22")).toBe("March 22nd, 2026");
    expect(formatEstimateDate("2026-03-13")).toBe("March 13th, 2026");
    expect(formatEstimateMoney(15000)).toBe("$15,000");
    expect(formatEstimateMoney(1234.5)).toBe("$1,234.50");
    const doc = buildEstimateDocument(source, { date: "2026-11-12", version: 1 });
    expect(estimateLineParts(doc.sections[0].lines[2])).toEqual({ label: "PDR Ceiling mural 170 sq ft, depending on detail", price: "$6,000 – $8,000" });
    expect(estimateLineParts(doc.sections[0].lines[3])).toEqual({ label: "ALTERNATE: Run in place plaster cove", price: "$3,100" });
  });

  it("calls a later version revised, and compares content regardless of version number", () => {
    const first = buildEstimateDocument(source, { date: "2026-11-12", version: 1, title: "Pricing breakdown" });
    const second = buildEstimateDocument(source, { date: "2026-11-12", version: 2, title: "Pricing breakdown" });
    expect(sameEstimateContent(first, second)).toBe(true);
    expect(buildEstimateDocument(source, { date: "2026-11-12", version: 2 }).title).toBe("Revised pricing for Gramercy Park Hotel");
    expect(sameEstimateContent(first, buildEstimateDocument(source, { date: "2026-11-13", version: 1, title: "Pricing breakdown" }))).toBe(false);
  });
});

describe("estimate comparison", () => {
  it("ignores key order, as Postgres jsonb returns it", () => {
    const doc = buildEstimateDocument(source, { date: "2026-11-12", version: 1 });
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(doc).reverse())));
    expect(sameEstimateContent(doc, reordered)).toBe(true);
  });

  it("puts the site under the title, naming the job only when the title doesn't", () => {
    expect(estimateProjectLine(buildEstimateDocument(source, { date: "2026-11-12", version: 1 }))).toBe("2 Lexington Ave, NY NY 10010");
    const chosen = buildEstimateDocument(source, { date: "2026-11-12", version: 1, title: "Pricing breakdown" });
    expect(estimateProjectLine(chosen)).toBe("Gramercy Park Hotel · 2 Lexington Ave, NY NY 10010");
    expect(estimateProjectLine({ ...chosen, project: { name: "Gramercy Park Hotel", address: null } })).toBe("Gramercy Park Hotel");
  });
});
