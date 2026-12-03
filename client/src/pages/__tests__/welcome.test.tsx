// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import Welcome from "../welcome";
import { queryClient } from "@/lib/queryClient";

const auth = vi.hoisted(() => ({ user: { id: "u1", isAdmin: true } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: auth.user }) }));

const blankSettings = { companyName: null, companyEmail: null, companyPhone: null, companyAddress: null, taxRate: "0.00", invoicePrefix: "INV", invoiceTerms: null };
let status: Record<string, unknown>;
let calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;

function mount() {
  const location = memoryLocation({ path: "/welcome", record: true });
  render(<QueryClientProvider client={queryClient}><Router hook={location.hook}><Welcome /></Router></QueryClientProvider>);
  return location;
}

describe("Welcome", () => {
  beforeEach(() => {
    queryClient.clear();
    auth.user = { id: "u1", isAdmin: true };
    calls = [];
    status = { companyDetails: false, clients: 0, jobs: 0, invoices: 0, dismissed: false, ready: false, complete: false };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: String(url), method, body });
      if (url === "/api/settings" && method === "PATCH") {
        status = { ...status, companyDetails: true };
        return Response.json({ ...blankSettings, ...body, invoicePrefix: "CFP" });
      }
      if (url === "/api/settings") return Response.json(blankSettings);
      if (url === "/api/clients" && method === "POST") {
        status = { ...status, clients: 1, ready: true };
        return Response.json({ id: "c1", ...body }, { status: 201 });
      }
      if (url === "/api/setup/status") return Response.json(status);
      return Response.json([]);
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("saves the company details in step 1, then asks for the first client", async () => {
    mount();
    expect(await screen.findByTestId("form-welcome-company")).toBeInTheDocument();
    expect(screen.getByTestId("welcome-step-1")).toHaveAttribute("data-state", "current");
    expect(screen.getByTestId("welcome-step-2")).toHaveAttribute("data-state", "next");

    fireEvent.change(screen.getByTestId("input-welcome-company-name"), { target: { value: "Conor Foy Plaster" } });
    expect(screen.getByTestId("text-welcome-prefix")).toHaveTextContent(/^CFP-\d{4}-0001$/);
    fireEvent.click(screen.getByTestId("button-welcome-save-company"));
    expect(await screen.findByText("Email is required")).toBeInTheDocument();
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);

    fireEvent.change(screen.getByTestId("input-welcome-company-email"), { target: { value: "conor@conorfoyplaster.com" } });
    fireEvent.change(screen.getByTestId("input-welcome-company-phone"), { target: { value: "(347) 452-3548" } });
    fireEvent.change(screen.getByTestId("input-welcome-company-address"), { target: { value: "416 Wilson Ave, Brooklyn, NY 11221" } });
    fireEvent.click(screen.getByTestId("button-welcome-save-company"));

    await waitFor(() => expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({
      companyName: "Conor Foy Plaster", companyEmail: "conor@conorfoyplaster.com", companyPhone: "(347) 452-3548",
      companyAddress: "416 Wilson Ave, Brooklyn, NY 11221", taxRate: "0", invoiceTerms: "Payment is due within 30 days of the invoice date.",
    }));
    expect(await screen.findByText("Step 2: Your first client")).toBeInTheDocument();
    expect(screen.getByTestId("welcome-step-1")).toHaveAttribute("data-state", "done");
    expect(screen.queryByTestId("button-cancel-client")).not.toBeInTheDocument();
  });

  it("adds the first client in step 2 and opens the Dashboard", async () => {
    status = { ...status, companyDetails: true };
    const location = mount();
    fireEvent.change(await screen.findByTestId("input-client-name"), { target: { value: "MG and Company" } });
    fireEvent.click(screen.getByTestId("button-save-client"));
    await waitFor(() => expect(location.history.at(-1)).toBe("/"));
    expect(calls.find((call) => call.url === "/api/clients" && call.method === "POST")?.body).toMatchObject({ name: "MG and Company" });
  });

  it("tells someone who isn't an admin that an admin has to do step 1", async () => {
    auth.user = { id: "u2", isAdmin: false };
    mount();
    expect(await screen.findByTestId("welcome-waiting-for-admin")).toHaveTextContent("An admin on your team needs to add the company details");
    expect(screen.queryByTestId("form-welcome-company")).not.toBeInTheDocument();
  });
});
