// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import Pricing, { type PricingRow } from "../pricing";
import { queryClient } from "@/lib/queryClient";

const row = (overrides: Partial<PricingRow>): PricingRow => ({
  jobId: "j", title: "Job", status: "scheduled", clientName: "MG and Company", address: null, createdAt: "2026-11-01T00:00:00Z",
  lineCount: 2, total: 1000, totalHigh: null, latest: null, ...overrides,
});
const rows = [
  row({ jobId: "old", title: "Gramercy Park Hotel", status: "in_progress", total: 46400, totalHigh: 48400, createdAt: "2026-01-27T00:00:00Z",
    latest: { id: "e1", version: 1, date: "2026-01-27", sentAt: "2026-01-27T15:00:00Z", acceptedAt: "2026-02-01T15:00:00Z" } }),
  row({ jobId: "nadia", title: "Nadia's", status: "quoted", total: 104400, createdAt: "2026-11-20T00:00:00Z",
    latest: { id: "e2", version: 2, date: "2026-11-28", sentAt: "2026-11-28T15:00:00Z", acceptedAt: null } }),
  row({ jobId: "empty", title: "Covert Street", status: "quoted", lineCount: 0, total: 0, clientName: "Ramp Contractors", createdAt: "2026-11-30T00:00:00Z" }),
];

describe("Pricing", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(rows)));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("lists quoted jobs first with their total and where the estimate stands", async () => {
    render(<QueryClientProvider client={queryClient}><Pricing /></QueryClientProvider>);
    const cards = await screen.findAllByTestId(/^pricing-row-/);
    expect(cards.map((card) => card.getAttribute("data-testid"))).toEqual(["pricing-row-empty", "pricing-row-nadia", "pricing-row-old"]);
    expect(screen.getByTestId("pricing-state-empty")).toHaveTextContent("No pricing yet");
    expect(screen.getByTestId("button-estimate-empty")).toBeDisabled();
    expect(screen.getByTestId("pricing-state-nadia")).toHaveTextContent("Sent November 28th, 2026 · version 2");
    expect(screen.getByTestId("pricing-total-nadia")).toHaveTextContent("$104,400");
    expect(screen.getByTestId("button-estimate-nadia")).toHaveAttribute("href", "/jobs/nadia/estimate");
    expect(screen.getByTestId("pricing-state-old")).toHaveTextContent("Accepted · version 1");
    expect(screen.getByTestId("pricing-total-old")).toHaveTextContent("$46,400 – $48,400");
  });

  it("searches by job or client", async () => {
    render(<QueryClientProvider client={queryClient}><Pricing /></QueryClientProvider>);
    await screen.findAllByTestId(/^pricing-row-/);
    fireEvent.change(screen.getByTestId("input-pricing-search"), { target: { value: "ramp" } });
    expect(screen.getAllByTestId(/^pricing-row-/).map((card) => card.getAttribute("data-testid"))).toEqual(["pricing-row-empty"]);
  });
});
