// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { username: "crew-lead", isAdmin: true }, logout: vi.fn(), isLoggingOut: false }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

function renderSidebar(path: string, setup?: Record<string, unknown>) {
  window.history.replaceState({}, "", path);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(["/api/inbox/tasks"], []);
  queryClient.setQueryData(["/api/change-orders"], []);
  queryClient.setQueryData(["/api/setup/status"], setup ?? { companyDetails: true, clients: 1, jobs: 0, invoices: 0, dismissed: false, ready: true, complete: false });
  return render(
    <QueryClientProvider client={queryClient}>
      <Router>
        <SidebarProvider>
          <AppSidebar />
        </SidebarProvider>
      </Router>
    </QueryClientProvider>,
  );
}

describe("AppSidebar", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState({}, "", "/");
  });

  it("renders exactly eleven main destinations and keeps Settings separate", () => {
    renderSidebar("/");
    const mainMenu = screen.getByText("Main menu").closest('[data-slot="sidebar-group"]');
    expect(mainMenu).not.toBeNull();
    const items = Array.from(mainMenu!.querySelectorAll('a[data-testid^="nav-"]'));
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Dashboard", "Clients", "Jobs", "Pricing", "Materials", "Invoices", "Change Orders",
      "Scheduling", "Employees", "Payroll", "Inbox",
    ]);
    expect(screen.getByText("Settings").closest('[data-slot="sidebar-group"]')).not.toBe(mainMenu);
    expect(screen.queryByTestId("nav-gusto-worksheet")).not.toBeInTheDocument();
  });

  it.each([
    ["/jobs/job-21", "nav-jobs"],
    ["/invoices/new", "nav-invoices"],
    ["/pricing", "nav-pricing"],
    ["/payroll/worksheet?employeeId=crew-8", "nav-payroll"],
    ["/employees", "nav-employees"],
  ])("marks the correct parent active for %s", (path, testId) => {
    renderSidebar(path);
    expect(screen.getByTestId(testId)).toHaveAttribute("data-active", "true");
  });

  it("locks every destination, Settings included, until setup is finished", () => {
    renderSidebar("/welcome", { companyDetails: false, clients: 0, jobs: 0, invoices: 0, dismissed: false, ready: false, complete: false });
    expect(screen.getByTestId("nav-finish-setup")).toHaveAttribute("href", "/welcome");
    for (const id of ["nav-dashboard", "nav-clients", "nav-pricing", "nav-inbox", "nav-settings"]) {
      const item = screen.getByTestId(id);
      expect(item.tagName).toBe("BUTTON");
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).toHaveAttribute("title", "Finish setup first");
    }
    expect(screen.getByText("Main menu").closest('[data-slot="sidebar-group"]')!.querySelectorAll('a[href="/invoices"]')).toHaveLength(0);
  });

  it("opens the menu once setup is finished", () => {
    renderSidebar("/");
    expect(screen.queryByTestId("nav-finish-setup")).not.toBeInTheDocument();
    expect(screen.getByTestId("nav-invoices").tagName).toBe("A");
  });
});
