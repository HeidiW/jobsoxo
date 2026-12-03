// First visit: two steps before the rest of JobsOxo opens. Step 1 saves the
// company details every invoice and estimate prints; step 2 adds the first
// client, since jobs, pricing and invoices all belong to one. Afterwards the
// app opens on the Dashboard, where the checklist shows what to do next.
import { useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useLocation } from "wouter";
import { Building2, Check, Users } from "lucide-react";
import type { Settings } from "@shared/schema";
import { isCompanyFieldFilled } from "@shared/company-setup";
import { invoicePrefixFromCompanyName, isDerivedInvoicePrefix } from "@shared/invoice-prefix";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ClientForm } from "@/components/clients/client-form";
import { SETUP_STATUS_URL } from "@/components/setup/setup-checklist";
import { useSetupGate } from "@/hooks/use-setup-gate";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

const DEFAULT_TERMS = "Payment is due within 30 days of the invoice date.";

const required = (label: string) => z.string().trim().min(1, `${label} is required`);
const companySchema = z.object({
  companyName: required("Company name"),
  companyEmail: required("Email").email("Enter a valid email"),
  companyPhone: required("Phone"),
  companyAddress: required("Address"),
  taxRate: required("Tax rate").refine((value) => isCompanyFieldFilled("taxRate", value), "Enter a tax rate from 0 to 100"),
  invoiceTerms: required("Invoice terms"),
});
type CompanyValues = z.infer<typeof companySchema>;

const inputClass = "h-12 rounded-[14px] border-2 border-jx-ink-3 bg-card px-4 text-[15px] font-medium text-jx-ink placeholder:text-jx-ink-3 focus-visible:ring-jx-green";
const labelClass = "text-[13px] font-semibold text-jx-ink";

function StepMarker({ number, label, state }: { number: number; label: string; state: "done" | "current" | "next" }) {
  return (
    <li className="flex items-center gap-2" data-testid={`welcome-step-${number}`} data-state={state} aria-current={state === "current" ? "step" : undefined}>
      <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold ${state === "next" ? "bg-jx-surface text-jx-ink-2" : "bg-jx-green text-white"}`} aria-hidden="true">
        {state === "done" ? <Check className="h-4 w-4" /> : number}
      </span>
      <span className={`text-sm font-semibold ${state === "next" ? "text-jx-ink-3" : "text-jx-ink"}`}>{label}</span>
    </li>
  );
}

function CompanyStep({ settings }: { settings: Settings | undefined }) {
  const { toast } = useToast();
  const form = useForm<CompanyValues>({
    resolver: zodResolver(companySchema),
    defaultValues: {
      companyName: settings?.companyName ?? "",
      companyEmail: settings?.companyEmail ?? "",
      companyPhone: settings?.companyPhone ?? "",
      companyAddress: settings?.companyAddress ?? "",
      taxRate: settings?.taxRate != null ? String(Number(settings.taxRate)) : "0",
      invoiceTerms: settings?.invoiceTerms?.trim() || DEFAULT_TERMS,
    },
  });
  const name = form.watch("companyName");
  // The server sets the prefix from the company name unless someone chose one.
  const prefix = isDerivedInvoicePrefix(settings?.invoicePrefix, settings?.companyName) ? invoicePrefixFromCompanyName(name) : settings?.invoicePrefix;

  const save = useMutation({
    mutationFn: async (values: CompanyValues) => (await apiRequest("PATCH", "/api/settings", values)).json(),
    onSuccess: (saved: Settings) => {
      queryClient.setQueryData(["/api/settings"], saved);
      void queryClient.invalidateQueries({ queryKey: [SETUP_STATUS_URL] });
    },
    onError: (error: Error) => toast({ title: "Couldn’t save your company details", description: error.message, variant: "destructive" }),
  });

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit((values) => { if (!save.isPending) save.mutate(values); })} className="space-y-5" noValidate data-testid="form-welcome-company">
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField control={form.control} name="companyName" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5 sm:col-span-2">
              <FormLabel className={labelClass}>Company name</FormLabel>
              <FormControl><Input {...field} autoComplete="organization" placeholder="Your painting company" className={inputClass} data-testid="input-welcome-company-name" /></FormControl>
              <FormMessage />
            </FormItem>
          )} />
          <FormField control={form.control} name="companyEmail" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5">
              <FormLabel className={labelClass}>Email</FormLabel>
              <FormControl><Input {...field} type="email" autoComplete="email" placeholder="office@yourcompany.com" className={inputClass} data-testid="input-welcome-company-email" /></FormControl>
              <FormMessage />
            </FormItem>
          )} />
          <FormField control={form.control} name="companyPhone" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5">
              <FormLabel className={labelClass}>Phone</FormLabel>
              <FormControl><Input {...field} type="tel" autoComplete="tel" placeholder="(212) 555-0100" className={inputClass} data-testid="input-welcome-company-phone" /></FormControl>
              <FormMessage />
            </FormItem>
          )} />
          <FormField control={form.control} name="companyAddress" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5 sm:col-span-2">
              <FormLabel className={labelClass}>Address</FormLabel>
              <FormControl><Input {...field} autoComplete="street-address" placeholder="Street, city, state and ZIP" className={inputClass} data-testid="input-welcome-company-address" /></FormControl>
              <FormMessage />
            </FormItem>
          )} />
          <FormField control={form.control} name="taxRate" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5">
              <FormLabel className={labelClass}>Sales tax rate (%)</FormLabel>
              <FormControl><Input {...field} inputMode="decimal" className={inputClass} data-testid="input-welcome-tax-rate" /></FormControl>
              <FormDescription className="text-xs text-jx-ink-2">Use 0 if you don’t charge sales tax.</FormDescription>
              <FormMessage />
            </FormItem>
          )} />
          <div className="min-w-0 space-y-1.5">
            <p className={labelClass}>Invoice numbers</p>
            <p className="flex h-12 items-center rounded-[14px] bg-jx-surface px-4 font-mono text-[15px] text-jx-ink" data-testid="text-welcome-prefix">{prefix || "INV"}-{new Date().getFullYear()}-0001</p>
            <p className="text-xs text-jx-ink-2">Taken from your company name. You can change it later in Settings.</p>
          </div>
          <FormField control={form.control} name="invoiceTerms" render={({ field }) => (
            <FormItem className="min-w-0 space-y-1.5 sm:col-span-2">
              <FormLabel className={labelClass}>Payment terms on invoices</FormLabel>
              <FormControl><Textarea {...field} rows={2} className="rounded-[14px] border-2 border-jx-ink-3 bg-card px-4 py-3 text-[15px] text-jx-ink focus-visible:ring-jx-green" data-testid="input-welcome-terms" /></FormControl>
              <FormMessage />
            </FormItem>
          )} />
        </div>
        <div className="flex justify-end border-t border-jx-line pt-4">
          <Button type="submit" disabled={save.isPending} className="min-h-12 rounded-full bg-jx-green px-7 font-bold text-white hover:bg-jx-green-hover" data-testid="button-welcome-save-company">
            {save.isPending ? "Saving…" : "Save and continue"}
          </Button>
        </div>
      </form>
    </Form>
  );
}

export default function Welcome() {
  const { user } = useAuth();
  const { status, step } = useSetupGate();
  const [, setLocation] = useLocation();
  const { data: settings, isLoading: settingsLoading } = useQuery<Settings>({ queryKey: ["/api/settings"] });
  const isAdmin = !!user?.isAdmin;

  // Scroll back to the top when the step changes, so step 2 starts at its heading.
  useEffect(() => { document.querySelector("main")?.scrollTo?.({ top: 0 }); }, [step]);

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <h1 className="font-display text-3xl !font-bold tracking-[-.03em] text-jx-ink">Welcome to JobsOxo</h1>
      <p className="mt-2 text-jx-ink-2">Two quick steps and you’re in. Everything else in the app (jobs, pricing, invoices, payroll and the inbox) builds on these.</p>

      <ol className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3" aria-label="Setup steps">
        <StepMarker number={1} label="Your company" state={step === 1 ? "current" : "done"} />
        <li aria-hidden="true" className="hidden h-0.5 w-10 bg-jx-line sm:block" />
        <StepMarker number={2} label="Your first client" state={step === 2 ? "current" : "next"} />
      </ol>

      <section className="mt-6 rounded-[24px] border-2 border-jx-line bg-card p-5 sm:p-7">
        {!status || settingsLoading ? (
          <div className="space-y-3"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
        ) : step === 1 ? (
          <>
            <div className="mb-5 flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-jx-green-tint text-jx-green-ink"><Building2 className="h-5 w-5" aria-hidden="true" /></div>
              <div>
                <h2 className="font-display text-xl !font-bold text-jx-ink">Step 1: Your company</h2>
                <p className="mt-1 text-sm text-jx-ink-2">This goes at the top of every invoice and estimate, and client replies come back to this email.</p>
              </div>
            </div>
            {isAdmin ? <CompanyStep settings={settings} /> : (
              <div className="rounded-2xl bg-jx-surface p-4 text-sm text-jx-ink" role="status" data-testid="welcome-waiting-for-admin">
                <p className="font-semibold">Waiting for an admin</p>
                <p className="mt-1 text-jx-ink-2">An admin on your team needs to add the company details before JobsOxo can be used. This page moves on by itself once they have.</p>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="mb-5 flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-jx-green-tint text-jx-green-ink"><Users className="h-5 w-5" aria-hidden="true" /></div>
              <div>
                <h2 className="font-display text-xl !font-bold text-jx-ink">Step 2: Your first client</h2>
                <p className="mt-1 text-sm text-jx-ink-2">Jobs, pricing and invoices all belong to a client, so add one you’re working for now. Only the name is required; the rest can wait.</p>
              </div>
            </div>
            <ClientForm
              showCancel={false}
              onClose={() => {}}
              onSaved={async () => {
                // The server refused everything else until now (the menu's
                // badges, for one), so reload it all now that the app is open.
                await queryClient.invalidateQueries();
                setLocation("/", { replace: true });
                // Open the Dashboard at the top, where the checklist shows what's next.
                requestAnimationFrame(() => document.querySelector("main")?.scrollTo?.({ top: 0 }));
              }}
            />
          </>
        )}
      </section>
    </div>
  );
}
