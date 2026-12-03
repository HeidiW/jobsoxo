// Once a job's pricing is agreed (accepted estimate, work under way, or
// invoiced), adding to it is usually a mistake: new work at the same site is
// a new job (another phase), extra work on this job is a change order. The
// banner says so up front; the chooser asks which one before any change.
import { Lock, FilePlus2, GitPullRequestArrow, PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export interface JobSafeguards {
  pricingAgreed: string[];
  invoices: Array<{ id: string; invoiceNumber: string; status: string; total: number; stage: string }>;
}

export type AgreedAction = { action: "add" } | { action: "edit" | "delete"; itemId: string };

export function AgreedPricingBanner({ jobTitle, reasons, unlocked, onNewJob }: { jobTitle: string; reasons: string[]; unlocked: boolean; onNewJob: () => void }) {
  return (
    <div className="mb-6 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100" role="status" data-testid="banner-pricing-agreed">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold"><Lock className="h-4 w-4 shrink-0" aria-hidden="true" />The pricing for {jobTitle} is agreed</p>
          <p className="mt-1 text-sm">{reasons.join(" ")}</p>
          <p className="mt-1 text-sm">
            {unlocked
              ? "You chose to change the agreed pricing. Changes here change the contract."
              : "New work at the same site (another phase) belongs in its own job. Extra work on this job goes in as a change order."}
          </p>
        </div>
        <Button variant="outline" size="sm" className="shrink-0 bg-white/70" onClick={onNewJob} data-testid="button-new-job-same-site">
          <FilePlus2 className="h-4 w-4 mr-1.5" />New job at this site
        </Button>
      </div>
    </div>
  );
}

const PROMPTS: Record<AgreedAction["action"], { title: string; change: string }> = {
  add: { title: "Add to agreed pricing?", change: "Add it to the agreed pricing" },
  edit: { title: "Change agreed pricing?", change: "Change the agreed pricing" },
  delete: { title: "Remove from agreed pricing?", change: "Remove it from the agreed pricing" },
};

export function AgreedPricingChooser({ pending, jobTitle, reasons, onNewJob, onChangeOrder, onChangeAgreed, onCancel }: {
  pending: AgreedAction | null;
  jobTitle: string;
  reasons: string[];
  onNewJob: () => void;
  onChangeOrder: () => void;
  onChangeAgreed: () => void;
  onCancel: () => void;
}) {
  const prompt = PROMPTS[pending?.action ?? "add"];
  return (
    <AlertDialog open={!!pending} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent className="rounded-3xl" data-testid="dialog-pricing-agreed">
        <AlertDialogHeader>
          <AlertDialogTitle>{prompt.title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm">
              <p>The pricing for <strong>{jobTitle}</strong> is already agreed. {reasons.join(" ")}</p>
              <p>What is this?</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-2">
          <Button variant="outline" className="h-auto justify-start whitespace-normal py-3 text-left" onClick={onNewJob} data-testid="choice-new-job">
            <FilePlus2 className="h-4 w-4 mr-2 shrink-0" />
            <span><strong>Separate work at the same site</strong><span className="block text-xs font-normal text-muted-foreground">Another phase or area. Start a new job with its own pricing and estimate.</span></span>
          </Button>
          {pending?.action === "add" && (
            <Button variant="outline" className="h-auto justify-start whitespace-normal py-3 text-left" onClick={onChangeOrder} data-testid="choice-change-order">
              <GitPullRequestArrow className="h-4 w-4 mr-2 shrink-0" />
              <span><strong>Extra work on this job</strong><span className="block text-xs font-normal text-muted-foreground">Add it as a change order, kept apart from the agreed pricing.</span></span>
            </Button>
          )}
          <Button variant="outline" className="h-auto justify-start whitespace-normal border-destructive/40 py-3 text-left" onClick={onChangeAgreed} data-testid="choice-change-agreed">
            <PencilLine className="h-4 w-4 mr-2 shrink-0" />
            <span><strong>{prompt.change}</strong><span className="block text-xs font-normal text-muted-foreground">Only if the client agreed a different price. This changes the contract.</span></span>
          </Button>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="choice-cancel">Cancel</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
