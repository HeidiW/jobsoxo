// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route } from "wouter";
import JobEstimate, { localToday } from "../job-estimate";
import { queryClient } from "@/lib/queryClient";
import { buildEstimateDocument } from "@shared/estimate";

const lines = [
  { section: "Paint", refs: "PT-1", description: "Kitchen and BOH, Ben Moore HP pre catalysed", amount: 7400 },
  { section: "Paint", description: "Are we covering the railings?", amount: 0, kind: "note" },
  { section: "Plaster", refs: "SF-100", description: "Limewash/plaster only", amount: 49000 },
  { section: "Plaster", description: "Including taping and level 5", amount: 61250, kind: "alternate" },
];
const docFor = (body: Record<string, unknown>, version = 1) => buildEstimateDocument(
  { company: { name: "Conor Foy Painting", address: "416 Wilson Avenue, Brooklyn 11221" }, job: { title: "Nadia's", address: "555 Greenwich St NY 10014" }, lines },
  { date: String(body.date ?? body.today), version, title: body.title as string | undefined, showTotal: (body.showTotal as boolean | undefined) ?? false, presentedTo: (body.presentedTo as string | undefined) ?? "MG and Company" },
);
const summary = { id: "est-1", version: 1, title: "Pricing for Nadia's", date: "2026-11-28", total: 56400, totalHigh: null, showTotal: false, sentAt: null, sentTo: [], acceptedAt: null, createdAt: "2026-11-28T15:00:00Z" };

let calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
let clicked: string[];
let history: Array<Record<string, unknown>>;
let jobInvoices: Array<Record<string, unknown>>;

describe("JobEstimate", () => {
  beforeEach(() => {
    queryClient.clear();
    calls = [];
    clicked = [];
    history = [];
    jobInvoices = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.getAttribute("href") ?? ""); });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const method = init?.method ?? "GET";
      calls.push({ url: String(url), method, body });
      if (url.endsWith("/estimate/preview")) return Response.json({ document: docFor(body), savedAs: null });
      if (url.endsWith("/estimates") && method === "POST") return Response.json(summary, { status: 201 });
      if (url.endsWith("/estimates")) return Response.json(history);
      if (url.endsWith("/safeguards")) return Response.json({ pricingAgreed: [], invoices: jobInvoices });
      if (url.endsWith("/send")) return Response.json({ ...summary, sentAt: "2026-11-28T16:00:00Z", sentTo: body.to });
      return Response.json({ id: "job-1", title: "Nadia's", client: { name: "MG and Company", email: "pm@example.test", additionalEmails: ["ap@example.test"] } });
    }));
    window.history.pushState({}, "", "/jobs/job-1/estimate");
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const mount = () => render(<QueryClientProvider client={queryClient}><Route path="/jobs/:id/estimate"><JobEstimate /></Route></QueryClientProvider>);

  it("previews today's estimate the way the client will read it", async () => {
    mount();
    const preview = await screen.findByTestId("estimate-preview");
    expect(calls.find((call) => call.url.endsWith("/estimate/preview"))?.body).toEqual({ today: localToday() });
    expect(within(preview).getByTestId("estimate-title")).toHaveTextContent("Pricing for Nadia's");
    expect(preview).toHaveTextContent("PT-1 Kitchen and BOH, Ben Moore HP pre catalysed");
    expect(preview).toHaveTextContent("$7,400");
    expect(preview).toHaveTextContent("ALTERNATE: Including taping and level 5");
    expect(preview).toHaveTextContent("Presented to MG and Company.");
    expect(screen.queryByTestId("estimate-total")).toBeNull();
    expect(screen.getByTestId("text-estimate-version")).toHaveTextContent("saves this as version 1");
  });

  it("shows a grand total when asked, noting that alternates are left out", async () => {
    mount();
    await screen.findByTestId("estimate-preview");
    fireEvent.click(screen.getByTestId("checkbox-estimate-total"));
    expect(await screen.findByTestId("estimate-total")).toHaveTextContent("TOTAL$56,400");
    expect(screen.getByText("Alternates are not included in the total.")).toBeInTheDocument();
  });

  it("saves a version and downloads it as Word", async () => {
    mount();
    await screen.findByTestId("estimate-preview");
    fireEvent.click(screen.getByTestId("button-download-docx"));
    await waitFor(() => expect(clicked).toEqual(["/api/estimates/est-1/file.docx"]));
    expect(calls.find((call) => call.url.endsWith("/estimates") && call.method === "POST")?.body).toEqual({ today: localToday() });
  });

  it("sends to the client's primary email plus anyone added, with a message", async () => {
    mount();
    await screen.findByTestId("estimate-preview");
    fireEvent.click(screen.getByTestId("button-send-estimate"));
    expect(await screen.findByTestId("checkbox-send-pm@example.test")).toBeChecked();
    expect(screen.getByTestId("checkbox-send-ap@example.test")).not.toBeChecked();
    fireEvent.change(screen.getByTestId("input-send-extra"), { target: { value: "kevin@example.test" } });
    fireEvent.change(screen.getByTestId("input-send-message"), { target: { value: "Revised numbers attached." } });
    fireEvent.click(screen.getByTestId("button-send-estimate-confirm"));
    await waitFor(() => expect(calls.find((call) => call.url.endsWith("/send"))?.body).toEqual({ to: ["pm@example.test", "kevin@example.test"], message: "Revised numbers attached." }));
  });

  it("offers the deposit invoice once a version is accepted and nothing has been invoiced", async () => {
    history = [{ ...summary, acceptedAt: "2026-11-30T15:00:00Z" }];
    mount();
    const deposit = await screen.findByTestId("button-deposit-invoice-1");
    expect(deposit).toHaveTextContent("Create deposit invoice");
    expect(deposit).toHaveAttribute("href", "/invoices/new?jobId=job-1&stage=deposit");
  });

  it("lists the job's invoices instead once it has been invoiced", async () => {
    history = [{ ...summary, acceptedAt: "2026-11-30T15:00:00Z" }];
    jobInvoices = [{ id: "inv-1", invoiceNumber: "CFP-2026-0008", status: "sent", total: 5000, stage: "deposit" }];
    mount();
    expect(await screen.findByTestId("text-invoiced-1")).toHaveTextContent("Invoiced: CFP-2026-0008");
    expect(screen.queryByTestId("button-deposit-invoice-1")).not.toBeInTheDocument();
  });

  it("doesn't offer an invoice for a version that isn't accepted", async () => {
    history = [summary];
    mount();
    await screen.findByTestId("estimate-version-1");
    expect(screen.queryByTestId("button-deposit-invoice-1")).not.toBeInTheDocument();
  });
});
