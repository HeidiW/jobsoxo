import { useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ClientForm } from "@/components/clients/client-form";
import { useForm, useFieldArray } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AddressAutocomplete } from "@/components/address-autocomplete";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient, ApiError } from "@/lib/queryClient";
import { trackEvent } from "@/lib/analytics";
import { Users, Plus, Trash2, Tag, UserPlus } from "lucide-react";
import { format } from "date-fns";
import { parseScheduleDate } from "@/pages/scheduling-logic";
import type { Job, Client, Employee, EmployeeAssignment } from "@shared/schema";

const jobFormSchema = z.object({
  clientId: z.string().min(1, "Client is required"),
  title: z.string().min(1, "Title is required"),
  description: z.string().optional(),
  address: z.string().optional(),
  status: z.enum(["quoted", "scheduled", "in_progress", "completed"]),
  squareFootage: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  estimatedTotal: z.string().optional(),
  employeeIds: z.array(z.string()).optional(),
  referenceCodes: z.array(z.object({ label: z.string(), code: z.string() })).optional(),
});

type JobFormValues = z.infer<typeof jobFormSchema>;

/** A job at the same address, as the server's same-site check reports it. */
interface SiteMatch { id: string; title: string; status: string; clientName: string | null; address: string | null }

const STATUS_WORDS: Record<string, string> = { quoted: "quoted", scheduled: "scheduled", in_progress: "in progress", completed: "completed" };

export default function JobForm({
  job,
  onSuccess,
  onClose,
  sameSiteAs,
}: {
  job?: Job;
  onSuccess: () => void;
  onClose: () => void;
  /** "New job at this site": start from this job's client and address, as separate work. */
  sameSiteAs?: Pick<Job, "id" | "title" | "clientId" | "address">;
}) {
  const { toast } = useToast();
  const isEdit = !!job;
  // A second job at the same address may be another phase (fine) or the same
  // work entered twice (not); the server asks, and the person answers here.
  const [siteMatches, setSiteMatches] = useState<SiteMatch[] | null>(null);
  const separateWork = useRef(!!sameSiteAs);

  const { data: clients } = useQuery<Client[]>({
    queryKey: ["/api/clients"],
  });
  // "Add a client" from the client picker opens the client form in place and
  // selects the new client when it's saved, so an empty list is never a wall.
  const [addingClient, setAddingClient] = useState(false);
  // Clients saved from the picker show up at once, before the list refetches.
  const [addedClients, setAddedClients] = useState<Client[]>([]);
  const clientOptions = [...(clients ?? []), ...addedClients.filter((added) => !clients?.some((client) => client.id === added.id))];
  const ADD_CLIENT = "__add_client__";

  const { data: employees } = useQuery<Employee[]>({
    queryKey: ["/api/employees"],
  });

  const { data: existingAssignments } = useQuery<EmployeeAssignment[]>({
    queryKey: ["/api/jobs", job?.id, "assignments"],
    enabled: isEdit && !!job?.id,
  });

  const existingCodes = (job?.referenceCodes as { label: string; code: string }[] | null | undefined) ?? [];

  const form = useForm<JobFormValues>({
    resolver: zodResolver(jobFormSchema),
    defaultValues: {
      clientId: job?.clientId || sameSiteAs?.clientId || "",
      title: job?.title || "",
      description: job?.description || "",
      address: job?.address || sameSiteAs?.address || "",
      status: (job?.status as JobFormValues["status"]) || "quoted",
      squareFootage: job?.squareFootage?.toString() || "",
      startDate: job?.startDate ? format(parseScheduleDate(job.startDate)!, "yyyy-MM-dd") : "",
      endDate: job?.endDate ? format(parseScheduleDate(job.endDate)!, "yyyy-MM-dd") : "",
      estimatedTotal: job?.estimatedTotal?.toString() || "",
      employeeIds: [],
      referenceCodes: existingCodes,
    },
  });

  const { fields: refFields, append: appendRef, remove: removeRef } = useFieldArray({
    control: form.control,
    name: "referenceCodes",
  });

  if (isEdit && existingAssignments && form.getValues("employeeIds")?.length === 0 && existingAssignments.length > 0) {
    form.setValue("employeeIds", existingAssignments.map((a) => a.employeeId));
  }

  const mutation = useMutation({
    mutationFn: async (data: JobFormValues) => {
      const url = isEdit ? `/api/jobs/${job.id}` : "/api/jobs";
      const method = isEdit ? "PATCH" : "POST";
      const { employeeIds, ...jobData } = data;
      const payload = {
        ...jobData,
        squareFootage: jobData.squareFootage ? parseFloat(jobData.squareFootage) : null,
        estimatedTotal: jobData.estimatedTotal ? parseFloat(jobData.estimatedTotal) : null,
        startDate: jobData.startDate ? new Date(jobData.startDate).toISOString() : null,
        endDate: jobData.endDate ? new Date(jobData.endDate).toISOString() : null,
        referenceCodes: jobData.referenceCodes ?? [],
        ...(!isEdit && separateWork.current ? { confirmSeparateWork: true } : {}),
      };
      const res = await apiRequest(method, url, payload);
      const savedJob = await res.json();
      await apiRequest("PUT", `/api/jobs/${savedJob.id}/assignments`, {
        employeeIds: employeeIds || [],
      });
      return savedJob;
    },
    onSuccess: (savedJob: Job) => {
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard"] });
      trackEvent("job_saved", {
        action: isEdit ? "updated" : "created",
        status: savedJob.status,
      });
      toast({
        title: isEdit ? "Job updated" : "Job created",
        description: `${form.getValues("title")} has been ${isEdit ? "updated" : "added"} successfully.`,
      });
      onSuccess();
      onClose();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.body?.code === "same_site_job") {
        setSiteMatches((error.body.jobs as SiteMatch[]) ?? []);
        return;
      }
      if (error instanceof ApiError && error.details) {
        Object.entries(error.details).forEach(([field, messages]) => {
          form.setError(field as keyof JobFormValues, {
            type: "server",
            message: Array.isArray(messages) ? messages[0] : String(messages),
          });
        });
        toast({ title: "Please fix the errors below", variant: "destructive" });
      } else {
        toast({ title: "Error", description: error.message, variant: "destructive" });
      }
    },
  });

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit((d) => mutation.mutate(d))} className="space-y-4">
        {sameSiteAs && !isEdit && (
          <div className="rounded-2xl border border-jx-line bg-jx-surface p-3 text-sm text-jx-ink" data-testid="note-same-site">
            New job at the same site as <strong>{sameSiteAs.title}</strong>, with its own pricing, estimate and invoices. Give it a name that tells the two apart, such as the phase or area.
          </div>
        )}
        <FormField
          control={form.control}
          name="clientId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Client *</FormLabel>
              {/* Client is required and never cleared from the picker; Radix emits "" when the option list changes under it. */}
              <Select onValueChange={(value) => { if (value === ADD_CLIENT) setAddingClient(true); else if (value !== "") field.onChange(value); }} value={field.value}>
                <FormControl>
                  <SelectTrigger data-testid="select-job-client">
                    <SelectValue placeholder={clients && clientOptions.length === 0 ? "No clients yet. Add one to continue" : "Select a client"} />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  <SelectItem value={ADD_CLIENT} data-testid="option-add-client">
                    <span className="inline-flex items-center gap-2 font-semibold text-jx-green-ink"><UserPlus className="h-4 w-4" aria-hidden="true" />Add a client…</span>
                  </SelectItem>
                  {clientOptions.map((client) => (
                    <SelectItem key={client.id} value={client.id}>{client.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {clients && clientOptions.length === 0 && <p className="text-xs text-jx-ink-2" data-testid="hint-no-clients">Jobs belong to a client. Add one here and it will be selected for this job.</p>}
              <FormMessage />
              <Dialog open={addingClient} onOpenChange={setAddingClient}>
                <DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden rounded-[28px] border-jx-line bg-card p-0 text-jx-ink sm:max-w-[640px]" data-testid="dialog-add-client">
                  <DialogHeader className="shrink-0 border-b border-jx-line px-6 py-5 sm:px-8">
                    <DialogTitle className="font-display text-2xl !font-bold tracking-[-.04em] text-jx-ink">Add a client</DialogTitle>
                    <p className="text-sm text-jx-ink-2">They'll be selected for this job as soon as they're saved.</p>
                  </DialogHeader>
                  <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
                    <ClientForm onClose={() => setAddingClient(false)} onSaved={(client) => { setAddedClients((current) => [...current, client]); field.onChange(client.id); }} />
                  </div>
                </DialogContent>
              </Dialog>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="title"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Job Title *</FormLabel>
              <FormControl>
                <Input placeholder={sameSiteAs ? `e.g. ${sameSiteAs.title}, Phase 2` : "Interior painting - Living Room"} {...field} data-testid="input-job-title" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <Textarea placeholder="Job details and requirements" {...field} data-testid="input-job-description" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="address"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Job Address</FormLabel>
              <FormControl>
                <AddressAutocomplete
                  value={field.value || ""}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  name={field.name}
                  ref={field.ref}
                  placeholder="Start typing a street address"
                  data-testid="input-job-address"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="status"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Status</FormLabel>
                <Select onValueChange={field.onChange} defaultValue={field.value}>
                  <FormControl>
                    <SelectTrigger data-testid="select-job-status">
                      <SelectValue placeholder="Select status" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    <SelectItem value="quoted">Quoted</SelectItem>
                    <SelectItem value="scheduled">Scheduled</SelectItem>
                    <SelectItem value="in_progress">In Progress</SelectItem>
                    <SelectItem value="completed">Completed</SelectItem>
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="squareFootage"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Square Footage</FormLabel>
                <FormControl>
                  <Input type="number" placeholder="1500" {...field} data-testid="input-job-sqft" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="startDate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Start Date</FormLabel>
                <FormControl>
                  <Input type="date" {...field} data-testid="input-job-start-date" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="endDate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>End Date</FormLabel>
                <FormControl>
                  <Input type="date" {...field} data-testid="input-job-end-date" />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <FormField
          control={form.control}
          name="estimatedTotal"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Estimated Total ($)</FormLabel>
              <FormControl>
                <Input type="number" step="0.01" placeholder="2500.00" {...field} data-testid="input-job-total" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        {/* Reference Codes */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium flex items-center gap-1.5">
              <Tag className="h-4 w-4" />
              Reference Codes
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              onClick={() => appendRef({ label: "", code: "" })}
              data-testid="button-add-reference-code"
            >
              <Plus className="h-3 w-3 mr-1" />
              Add Code
            </Button>
          </div>
          {refFields.length === 0 && (
            <p className="text-xs text-muted-foreground py-1">
              No reference codes — add permit numbers, PO numbers, project IDs, etc.
            </p>
          )}
          <div className="space-y-2">
            {refFields.map((field, index) => (
              <div key={field.id} className="flex gap-2 items-start">
                <FormField
                  control={form.control}
                  name={`referenceCodes.${index}.label`}
                  render={({ field: f }) => (
                    <FormItem className="flex-1 min-w-0">
                      <FormControl>
                        <Input
                          placeholder="Label (e.g. PO No.)"
                          {...f}
                          className="text-sm"
                          data-testid={`input-ref-label-${index}`}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name={`referenceCodes.${index}.code`}
                  render={({ field: f }) => (
                    <FormItem className="flex-1 min-w-0">
                      <FormControl>
                        <Input
                          placeholder="Code (e.g. PO-2024-001)"
                          {...f}
                          className="text-sm"
                          data-testid={`input-ref-code-${index}`}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-9 w-9 shrink-0 text-muted-foreground hover:text-destructive"
                  onClick={() => removeRef(index)}
                  data-testid={`button-remove-ref-${index}`}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>
        </div>

        {employees && employees.length > 0 && (
          <FormField
            control={form.control}
            name="employeeIds"
            render={({ field }) => (
              <FormItem>
                <FormLabel className="flex items-center gap-1.5">
                  <Users className="h-4 w-4" />
                  Assigned Employees
                </FormLabel>
                <div className="rounded-md border divide-y max-h-40 overflow-y-auto">
                  {employees.map((emp) => {
                    const checked = field.value?.includes(emp.id) ?? false;
                    return (
                      <label
                        key={emp.id}
                        className="flex items-center gap-3 px-3 py-2 cursor-pointer hover:bg-muted/50 transition-colors"
                        data-testid={`checkbox-employee-${emp.id}`}
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(val) => {
                            const current = field.value ?? [];
                            field.onChange(val ? [...current, emp.id] : current.filter((id) => id !== emp.id));
                          }}
                        />
                        <span className="text-sm">{emp.name}</span>
                        {emp.position && (
                          <span className="text-xs text-muted-foreground ml-auto">{emp.position}</span>
                        )}
                      </label>
                    );
                  })}
                </div>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        {siteMatches && siteMatches.length > 0 && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100" role="alert" data-testid="panel-same-site-jobs">
            <p className="font-semibold">There's already a job at this address</p>
            <ul className="mt-2 space-y-1">
              {siteMatches.map((match) => (
                <li key={match.id}>
                  <Link href={`/jobs/${match.id}`} className="font-medium underline" onClick={onClose} data-testid={`link-same-site-${match.id}`}>{match.title}</Link>
                  <span className="text-amber-900/80 dark:text-amber-100/80"> · {[match.clientName, STATUS_WORDS[match.status] ?? match.status].filter(Boolean).join(" · ")}</span>
                </li>
              ))}
            </ul>
            <p className="mt-2">If this is the same work, open that job instead. If it's separate work at the same site, such as another phase, create it as a new job.</p>
            <Button
              type="button"
              className="mt-3"
              disabled={mutation.isPending}
              onClick={() => { separateWork.current = true; setSiteMatches(null); void form.handleSubmit((values) => mutation.mutate(values))(); }}
              data-testid="button-confirm-separate-work"
            >
              It's separate work, create the job
            </Button>
          </div>
        )}
        <div className="flex justify-end gap-2 pt-4">
          <Button type="button" variant="outline" onClick={onClose} data-testid="button-cancel-job">
            Cancel
          </Button>
          <Button type="submit" disabled={mutation.isPending} data-testid="button-save-job">
            {mutation.isPending ? "Saving..." : isEdit ? "Update Job" : "Create Job"}
          </Button>
        </div>
      </form>
    </Form>
  );
}
