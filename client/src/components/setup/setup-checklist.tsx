// "Set up your business": shown at the top of the dashboard until the whole
// workflow has been through once (company, client, job, estimate, invoice,
// crew, payroll; connecting Gmail is optional), so a new account knows what
// to do next and in what order. Each step links to where it's done. The card
// hides itself once every required step is done, or when an admin dismisses
// it for the whole team.
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowRight, Check, ClipboardCheck, X } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest, queryClient } from "@/lib/queryClient";

export interface SetupStatus {
  companyDetails: boolean;
  clients: number;
  jobs: number;
  invoices: number;
  estimates: number;
  employees: number;
  payrollRuns: number;
  gmailConnected: boolean;
  dismissed: boolean;
  /** Company details saved and at least one client: the app is unlocked. */
  ready: boolean;
  complete: boolean;
}

export const SETUP_STATUS_URL = "/api/setup/status";

export interface SetupStep { key: string; label: string; hint: string; href: string; done: boolean; optional?: boolean }

export function setupSteps(status: SetupStatus): SetupStep[] {
  return [
    { key: "company", label: "Add your company details", hint: "Name, email and address go on every invoice.", href: "/settings", done: status.companyDetails },
    { key: "client", label: "Add your first client", hint: "Jobs and invoices belong to a client, so this comes first.", href: "/clients?new=1", done: status.clients > 0 },
    { key: "job", label: "Create a job for that client", hint: "One job per body of work. Another phase at the same site is its own job.", href: "/jobs?new=1", done: status.jobs > 0 },
    { key: "estimate", label: "Price the job and send the estimate", hint: "Add the job's prices on Pricing, then download or email the estimate.", href: "/pricing", done: (status.estimates ?? 0) > 0 },
    { key: "invoice", label: "Send your first invoice", hint: "Once the estimate is accepted, start with the deposit.", href: "/invoices/new", done: status.invoices > 0 },
    { key: "crew", label: "Add your crew", hint: "Each employee's day rate and contact details, for hours and payroll.", href: "/employees", done: (status.employees ?? 0) > 0 },
    { key: "payroll", label: "Run your first payroll", hint: "Hours flow into a Gusto pay run you review and submit.", href: "/payroll", done: (status.payrollRuns ?? 0) > 0 },
    { key: "gmail", label: "Connect your Gmail", hint: "Client emails show up in Inbox, updated every morning.", href: "/inbox?view=gmail", done: !!status.gmailConnected, optional: true },
  ];
}

function isSetupStatus(value: unknown): value is SetupStatus {
  return !!value && typeof value === "object" && "clients" in value && "complete" in value;
}

export function SetupChecklist() {
  const { user } = useAuth();
  const query = useQuery<SetupStatus>({ queryKey: [SETUP_STATUS_URL] });
  const dismiss = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/setup/dismiss")).json(),
    onSuccess: (next) => queryClient.setQueryData([SETUP_STATUS_URL], next),
  });
  const status = query.data;
  if (!isSetupStatus(status) || status.complete || status.dismissed) return null;

  const steps = setupSteps(status);
  const required = steps.filter((step) => !step.optional);
  const doneCount = required.filter((step) => step.done).length;
  const next = steps.find((step) => !step.done);

  return (
    <section aria-labelledby="setup-checklist-title" className="rounded-[24px] border-2 border-jx-green bg-jx-green-tint p-5 sm:p-6" data-testid="setup-checklist">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-jx-green text-white"><ClipboardCheck className="h-5 w-5" aria-hidden="true" /></div>
          <div>
            <h2 id="setup-checklist-title" className="font-display text-2xl !font-bold tracking-[-.03em] text-jx-ink">Set up your business</h2>
            <p className="mt-1 text-sm text-jx-ink-2">{doneCount} of {required.length} done. Do these in order and everything else in JobsOxo falls into place.</p>
          </div>
        </div>
        {user?.isAdmin && (
          <button type="button" onClick={() => dismiss.mutate()} disabled={dismiss.isPending} aria-label="Dismiss setup checklist"
            className="inline-flex min-h-10 items-center gap-1 rounded-full px-3 text-xs font-semibold text-jx-ink-2 hover:bg-white/60" data-testid="button-dismiss-setup">
            <X className="h-4 w-4" aria-hidden="true" />Hide for everyone
          </button>
        )}
      </div>
      <ol className="mt-4 grid gap-2 sm:grid-cols-2">
        {steps.map((step, index) => (
          <li key={step.key} data-testid={`setup-step-${step.key}`} data-done={step.done}>
            <Link href={step.href} className={`flex min-h-[72px] items-center gap-3 rounded-2xl border px-4 py-3 transition-colors ${step.done ? "border-transparent bg-white/50 text-jx-ink-3" : step === next ? "border-jx-green bg-white shadow-sm" : "border-transparent bg-white/70"}`}>
              <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold ${step.done ? "bg-jx-green text-white" : "bg-jx-surface text-jx-ink"}`} aria-hidden="true">
                {step.done ? <Check className="h-4 w-4" /> : index + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-sm font-semibold ${step.done ? "line-through" : "text-jx-ink"}`}>
                  {step.label}
                  {step.optional && <span className="ml-1.5 rounded-full bg-jx-surface px-2 py-0.5 text-[11px] font-medium text-jx-ink-2 no-underline">Optional</span>}
                </span>
                {!step.done && <span className="mt-0.5 block text-xs text-jx-ink-2">{step.hint}</span>}
              </span>
              {step === next && <ArrowRight className="h-4 w-4 shrink-0 text-jx-green-ink" aria-hidden="true" />}
            </Link>
          </li>
        ))}
      </ol>
    </section>
  );
}
