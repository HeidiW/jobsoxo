// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import JobForm from "@/components/job-form";
import { queryClient } from "@/lib/queryClient";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn() }));
vi.mock("@/components/address-autocomplete", () => ({
  AddressAutocomplete: ({ value, onChange }: { value?: string; onChange?: (value: string) => void }) => (
    <input aria-label="Address" value={value ?? ""} onChange={(event) => onChange?.(event.target.value)} data-testid="input-address" />
  ),
}));

const pointerMethods = ["hasPointerCapture", "setPointerCapture", "releasePointerCapture", "scrollIntoView"];
const descriptors = new Map<string, PropertyDescriptor | undefined>();
const phase1 = { id: "job-1", title: "Gramercy Rose and Jade Bars", clientId: "c1", address: "2 Lexington Ave, New York, NY 10010" };
let posts: Array<Record<string, unknown>>;
let onSuccess: ReturnType<typeof vi.fn<() => void>>;

function mount(props: Partial<Parameters<typeof JobForm>[0]> = {}) {
  return render(
    <QueryClientProvider client={queryClient}>
      <Router><JobForm onSuccess={onSuccess} onClose={() => {}} {...props} /></Router>
    </QueryClientProvider>,
  );
}

describe("JobForm: a second job at the same site", () => {
  beforeAll(() => {
    pointerMethods.forEach((method) => {
      descriptors.set(method, Object.getOwnPropertyDescriptor(HTMLElement.prototype, method));
      Object.defineProperty(HTMLElement.prototype, method, { configurable: true, value: method === "hasPointerCapture" ? () => false : () => {} });
    });
  });
  afterAll(() => pointerMethods.forEach((method) => {
    const descriptor = descriptors.get(method);
    if (descriptor) Object.defineProperty(HTMLElement.prototype, method, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, method);
  }));
  beforeEach(() => {
    queryClient.clear();
    posts = [];
    onSuccess = vi.fn<() => void>();
    vi.stubGlobal("PointerEvent", MouseEvent);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "/api/clients") return Response.json([{ id: "c1", name: "MG and Company" }]);
      if (String(url) === "/api/jobs" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        if (!body.confirmSeparateWork) {
          return Response.json({ code: "same_site_job", error: "There's already a job at this address", jobs: [{ ...phase1, status: "in_progress", clientName: "MG and Company" }] }, { status: 409 });
        }
        return Response.json({ id: "job-3", ...body }, { status: 201 });
      }
      return Response.json([]);
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("shows the job already at that address and creates the new one only when it's separate work", async () => {
    mount();
    await waitFor(() => expect(queryClient.getQueryData(["/api/clients"])).toBeTruthy());
    await userEvent.click(screen.getByTestId("select-job-client"));
    await userEvent.click(await screen.findByRole("option", { name: "MG and Company" }));
    fireEvent.change(screen.getByTestId("input-job-title"), { target: { value: "Gramercy Phase 3" } });
    fireEvent.change(screen.getByTestId("input-address"), { target: { value: "2 Lexington Avenue" } });
    fireEvent.click(screen.getByTestId("button-save-job"));

    const panel = await screen.findByTestId("panel-same-site-jobs");
    expect(panel).toHaveTextContent("There's already a job at this address");
    expect(panel).toHaveTextContent("Gramercy Rose and Jade Bars · MG and Company · in progress");
    expect(screen.getByTestId("link-same-site-job-1")).toHaveAttribute("href", "/jobs/job-1");
    expect(onSuccess).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("button-confirm-separate-work"));
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ title: "Gramercy Phase 3", confirmSeparateWork: true });
  });

  it("starts from the other job's client and address when opened as a new job at the same site", async () => {
    mount({ sameSiteAs: phase1 });
    expect(await screen.findByTestId("note-same-site")).toHaveTextContent("New job at the same site as Gramercy Rose and Jade Bars");
    expect(screen.getByTestId("input-address")).toHaveValue("2 Lexington Ave, New York, NY 10010");
    await waitFor(() => expect(screen.getByTestId("select-job-client")).toHaveTextContent("MG and Company"));
    fireEvent.change(screen.getByTestId("input-job-title"), { target: { value: "Gramercy Park Hotel, Phase 3" } });
    fireEvent.click(screen.getByTestId("button-save-job"));
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(posts).toEqual([expect.objectContaining({ clientId: "c1", address: "2 Lexington Ave, New York, NY 10010", confirmSeparateWork: true })]);
  });
});
