// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import GmailTodos from "@/pages/gmail-todos";
import { queryClient } from "@/lib/queryClient";

function seed({ connected = true, hour = 8, lastSyncedAt = null as string | null } = {}) {
  queryClient.setQueryData(["/api/inbox/status"], { connected, email: connected ? "conor@example.test" : null });
  queryClient.setQueryData(["/api/inbox/tasks"], []);
  queryClient.setQueryData(["/api/inbox/tasks/hidden"], []);
  queryClient.setQueryData(["/api/inbox/last-sync"], { lastSyncedAt });
  queryClient.setQueryData(["/api/clients"], []);
  queryClient.setQueryData(["/api/settings"], { inboxSyncHour: hour });
}

const mount = () => render(<QueryClientProvider client={queryClient}><Router><GmailTodos /></Router></QueryClientProvider>);

describe("Gmail inbox update line", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
  });
  afterEach(() => { cleanup(); queryClient.clear(); vi.unstubAllGlobals(); });

  it("says the inbox updates daily at the hour set in Settings", async () => {
    seed();
    mount();
    expect(await screen.findByTestId("text-inbox-sync-schedule")).toHaveTextContent(/^Updated daily at 8 am$/);
  });

  it("adds when it last updated, and follows a changed hour", async () => {
    const today = new Date();
    today.setHours(8, 0, 0, 0);
    seed({ hour: 7, lastSyncedAt: today.toISOString() });
    mount();
    expect(await screen.findByTestId("text-inbox-sync-schedule")).toHaveTextContent("Updated daily at 7 am · last updated 8:00 am");
  });

  it("doesn't show the schedule before Gmail is connected", async () => {
    seed({ connected: false });
    mount();
    await screen.findByText(/connect/i, undefined, { timeout: 2000 }).catch(() => null);
    expect(screen.queryByTestId("text-inbox-sync-schedule")).not.toBeInTheDocument();
  });
});
