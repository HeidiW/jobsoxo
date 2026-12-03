// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { CompanySetupGate } from "@/components/company-setup-gate";
import type { SetupStatus } from "@/components/setup/setup-checklist";
import { queryClient } from "@/lib/queryClient";

const status = (over: Partial<SetupStatus>): SetupStatus => ({
  companyDetails: true, clients: 1, jobs: 0, invoices: 0, estimates: 0, employees: 0, payrollRuns: 0, gmailConnected: false, dismissed: false, ready: true, complete: false, ...over,
});

function renderAt(path: string, setup: SetupStatus | null) {
  if (setup) queryClient.setQueryData(["/api/setup/status"], setup);
  const location = memoryLocation({ path, record: true });
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={location.hook}>
        <CompanySetupGate />
      </Router>
    </QueryClientProvider>,
  );
  return location;
}

describe("CompanySetupGate", () => {
  beforeEach(() => queryClient.clear());
  afterEach(() => { cleanup(); queryClient.clear(); });

  it("keeps everyone on the welcome screen until the company details are saved", async () => {
    const location = renderAt("/invoices", status({ companyDetails: false, clients: 0, ready: false }));
    await waitFor(() => expect(location.history.at(-1)).toBe("/welcome"));
  });

  it("still locks the app after the company details while there's no client", async () => {
    const location = renderAt("/settings", status({ clients: 0, ready: false }));
    await waitFor(() => expect(location.history.at(-1)).toBe("/welcome"));
  });

  it("leaves people where they are once setup is done", async () => {
    const location = renderAt("/invoices", status({}));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(location.history).toEqual(["/invoices"]);
  });

  it("sends someone who opens the welcome screen after setup to the Dashboard", async () => {
    const location = renderAt("/welcome", status({}));
    await waitFor(() => expect(location.history.at(-1)).toBe("/"));
  });

  it("doesn't move anyone while the status is still loading", async () => {
    const location = renderAt("/jobs", null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(location.history).toEqual(["/jobs"]);
  });
});
