// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import JobLineItems from "../job-line-items";
import { queryClient } from "@/lib/queryClient";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// jsdom has no ResizeObserver; the line form's Radix checkboxes measure with it.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const job = { id: "job-1", title: "Gramercy Rose and Jade Bars", clientId: "c1", address: "2 Lexington Ave", status: "in_progress", client: { id: "c1", name: "MG and Company" } };
const line = { id: "line-1", jobId: "job-1", invoiceId: null, kind: "priced", category: "other", description: "Painted GWB", quantity: "1", unit: "lump", rate: "15000", amount: "15000", amountHigh: null, section: null, refs: "P-01", isChangeOrder: false, changeOrderReason: null, status: "pending", sortOrder: 1 };
let agreed: string[];
let calls: Array<{ url: string; method: string }>;

function mount() {
  const location = memoryLocation({ path: "/jobs/job-1/line-items", record: true });
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={location.hook}><Route path="/jobs/:id/line-items"><JobLineItems /></Route></Router>
    </QueryClientProvider>,
  );
  return location;
}

describe("Pricing page on a job whose pricing is agreed", () => {
  beforeEach(() => {
    queryClient.clear();
    calls = [];
    agreed = ["The job is in progress.", "Its agreed total is $129,000."];
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url: String(url), method });
      if (url === "/api/jobs/job-1") return Response.json(job);
      if (url === "/api/jobs/job-1/line-items") return Response.json([line]);
      if (url === "/api/jobs/job-1/safeguards") return Response.json({ pricingAgreed: agreed, invoices: [] });
      if (method === "DELETE") return new Response(null, { status: 204 });
      return Response.json([]);
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("says the pricing is agreed and why, with a way to start a new job at the same site", async () => {
    const location = mount();
    const banner = await screen.findByTestId("banner-pricing-agreed");
    expect(banner).toHaveTextContent("The pricing for Gramercy Rose and Jade Bars is agreed");
    expect(banner).toHaveTextContent("The job is in progress. Its agreed total is $129,000.");
    fireEvent.click(screen.getByTestId("button-new-job-same-site"));
    expect(location.history.at(-1)).toBe("/jobs?new=1&from=job-1");
  });

  it("asks what the new item is before adding: a new job, a change order, or a change to the agreed price", async () => {
    const location = mount();
    await screen.findByTestId("banner-pricing-agreed");
    fireEvent.click(screen.getByTestId("button-add-line-item"));
    expect(await screen.findByTestId("dialog-pricing-agreed")).toHaveTextContent("Add to agreed pricing?");
    expect(screen.queryByTestId("checkbox-change-order")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("choice-change-order"));
    const changeOrder = await screen.findByTestId("checkbox-change-order");
    expect(changeOrder).toHaveAttribute("data-state", "checked");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("checkbox-change-order")).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId("button-add-line-item"));
    fireEvent.click(await screen.findByTestId("choice-new-job"));
    expect(location.history.at(-1)).toBe("/jobs?new=1&from=job-1");
  });

  it("deletes from agreed pricing only after the person chooses to change it, and says so to the server", async () => {
    mount();
    await screen.findByTestId("banner-pricing-agreed");
    fireEvent.pointerDown(screen.getByTestId("button-item-actions-line-1"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByTestId("button-delete-item-line-1"));
    expect(await screen.findByTestId("dialog-pricing-agreed")).toHaveTextContent("Remove from agreed pricing?");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByTestId("choice-change-agreed"));
    await waitFor(() => expect(calls.find((call) => call.method === "DELETE")?.url).toBe("/api/line-items/line-1?confirmAgreedChange=1"));
    expect(screen.getByTestId("banner-pricing-agreed")).toHaveTextContent("You chose to change the agreed pricing.");
  });

  it("works as before while the pricing is still open", async () => {
    agreed = [];
    mount();
    await screen.findByText("Painted GWB");
    expect(screen.queryByTestId("banner-pricing-agreed")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-add-line-item"));
    expect(await screen.findByTestId("checkbox-change-order")).toHaveAttribute("data-state", "unchecked");
    expect(screen.getByTestId("button-create-invoice-from-items")).toHaveAttribute("href", "/invoices/new?jobId=job-1&stage=deposit");
    expect(screen.queryByTestId("dialog-pricing-agreed")).not.toBeInTheDocument();
  });
});
