import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useParams, useLocation, Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { AgreedPricingBanner, AgreedPricingChooser, type AgreedAction, type JobSafeguards } from "@/components/pricing/agreed-pricing";
import { useToast } from "@/hooks/use-toast";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { apiRequest, queryClient, ApiError } from "@/lib/queryClient";
import { positiveNumericField } from "@/lib/positive-numeric-field";
import {
  Plus,
  ArrowLeft,
  Trash2,
  Edit,
  MoreHorizontal,
  Ruler,
  FileText,
  PanelRightClose,
  PanelRightOpen,
  ArrowUp,
  ArrowDown,
  FileDown,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Job, Client, LineItem } from "@shared/schema";
import { LINE_ITEM_KINDS, countsTowardTotal, type LineItemKind } from "@shared/estimate";

const LINE_KIND_LABELS: Record<LineItemKind, { label: string; hint: string }> = {
  priced: { label: "Priced item", hint: "Counts toward the job total." },
  included: { label: "Included, no separate price", hint: "Listed as scope; its cost is in another price, like a section total." },
  alternate: { label: "Alternate", hint: "Offered at its own price; not added to the total." },
  note: { label: "Note", hint: "A question, exclusion or condition. No price." },
};

/** Checks one value with a field validator and copies its message onto the form. */
function checkField(schema: z.ZodTypeAny, value: unknown, path: string, ctx: z.RefinementCtx) {
  const result = schema.safeParse(value);
  if (!result.success) ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error.issues[0].message, path: [path] });
  return result.success;
}

export const lineItemFormSchema = z
  .object({
    kind: z.enum(LINE_ITEM_KINDS).default("priced"),
    // A lump sum is one price for the item; "rate" is quantity × rate.
    pricing: z.enum(["lump", "rate"]).default("rate"),
    section: z.string().optional(),
    refs: z.string().optional(),
    category: z.enum(["materials", "labor", "square_footage", "other"]),
    description: z.string().min(1, "Description is required"),
    quantity: z.string(),
    unit: z.string().min(1, "Unit is required"),
    rate: z.string(),
    amount: z.string(),
    amountHigh: z.string().optional(),
    isChangeOrder: z.boolean().default(false),
    changeOrderReason: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.kind === "included" || data.kind === "note") return;
    if (data.pricing === "rate") {
      const okQty = checkField(positiveNumericField("Quantity"), data.quantity, "quantity", ctx);
      const okRate = checkField(positiveNumericField("Rate"), data.rate, "rate", ctx);
      if (!okQty || !okRate) return;
    }
    if (!checkField(positiveNumericField("Amount"), data.amount, "amount", ctx)) return;
    const amount = parseFloat(data.amount);
    if (data.pricing === "rate") {
      const expected = parseFloat(data.quantity) * parseFloat(data.rate);
      if (Math.abs(amount - expected) > 0.001) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Amount must equal quantity × rate (expected ${expected.toFixed(2)}, got ${amount.toFixed(2)})`,
          path: ["amount"],
        });
      }
    }
    if (data.amountHigh?.trim()) {
      const high = parseFloat(data.amountHigh);
      if (isNaN(high) || !(high > amount)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Top of range must be more than the amount", path: ["amountHigh"] });
      }
    }
  });

type LineItemFormValues = z.infer<typeof lineItemFormSchema>;

interface JobWithClient extends Job {
  client: Client;
}

interface PreviewInfo {
  delta: number;
  category: string;
  isChangeOrder: boolean;
}

const isLumpSum = (item: LineItem) => item.unit === "lump" || (Number(item.quantity) === 1 && Number(item.rate) === Number(item.amount) && item.unit === "flat");

function LineItemForm({
  jobId,
  lineItem,
  sections,
  onSuccess,
  onClose,
  onPreviewChange,
  savedTotal,
  sidebarOpen,
  confirmAgreedChange = false,
  startAsChangeOrder = false,
}: {
  jobId: string;
  lineItem?: LineItem;
  sections: string[];
  onSuccess: () => void;
  onClose: () => void;
  onPreviewChange?: (info: PreviewInfo | null) => void;
  savedTotal?: number;
  sidebarOpen?: boolean;
  /** The person chose to change the job's agreed pricing (see AgreedPricingChooser). */
  confirmAgreedChange?: boolean;
  /** Opened as "extra work on this job" from the agreed-pricing chooser. */
  startAsChangeOrder?: boolean;
}) {
  const { toast } = useToast();
  const isEdit = !!lineItem;
  const savedKind = (lineItem?.kind as LineItemKind | undefined) ?? "priced";
  const savedPriced = savedKind === "priced" || savedKind === "alternate";

  const form = useForm<LineItemFormValues>({
    resolver: zodResolver(lineItemFormSchema),
    defaultValues: {
      kind: savedKind,
      // New lines start as a lump sum, which is how estimates are written.
      pricing: !lineItem || !savedPriced || isLumpSum(lineItem) ? "lump" : "rate",
      section: lineItem?.section || "",
      refs: lineItem?.refs || "",
      category: (lineItem?.category as LineItemFormValues["category"]) || "other",
      description: lineItem?.description || "",
      quantity: lineItem && savedPriced && !isLumpSum(lineItem) ? lineItem.quantity.toString() : "",
      unit: lineItem && savedPriced && !isLumpSum(lineItem) ? lineItem.unit : "sqft",
      rate: lineItem && savedPriced && !isLumpSum(lineItem) ? lineItem.rate.toString() : "",
      amount: lineItem && savedPriced ? lineItem.amount.toString() : "",
      amountHigh: lineItem?.amountHigh?.toString() || "",
      isChangeOrder: lineItem?.isChangeOrder || startAsChangeOrder,
      changeOrderReason: lineItem?.changeOrderReason || "",
    },
  });

  const kind = form.watch("kind");
  const pricing = form.watch("pricing");
  const isChangeOrder = form.watch("isChangeOrder");
  const watchedQuantity = form.watch("quantity");
  const watchedRate = form.watch("rate");
  const watchedAmount = form.watch("amount");
  const watchedCategory = form.watch("category");
  const [showRange, setShowRange] = useState(!!lineItem?.amountHigh);
  const hasPrice = kind === "priced" || kind === "alternate";

  const computedAmount = (() => {
    if (!hasPrice) return 0;
    if (pricing === "lump") {
      const a = parseFloat(watchedAmount);
      return isNaN(a) || !isFinite(a) || a < 0 ? 0 : a;
    }
    const q = parseFloat(watchedQuantity);
    const r = parseFloat(watchedRate);
    if (isNaN(q) || isNaN(r) || !isFinite(q) || !isFinite(r)) return 0;
    if (q <= 0 || r < 0) return 0;
    return q * r;
  })();

  useEffect(() => {
    if (pricing === "rate" && computedAmount > 0) {
      form.setValue("amount", computedAmount.toFixed(2), { shouldValidate: true });
    }
  }, [pricing, computedAmount, form]);

  // Only priced lines move the job total; alternates and notes don't.
  const counted = kind === "priced";
  const savedAmount = isEdit && countsTowardTotal(lineItem.kind) ? Number(lineItem.amount) : 0;
  const delta = (counted ? computedAmount : 0) - savedAmount;

  const runningTotal = (savedTotal ?? 0) + delta;

  useEffect(() => {
    if (onPreviewChange) {
      onPreviewChange({
        delta,
        category: watchedCategory,
        isChangeOrder,
      });
    }
  }, [delta, watchedCategory, isChangeOrder, onPreviewChange]);

  useEffect(() => {
    return () => {
      if (onPreviewChange) onPreviewChange(null);
    };
  }, [onPreviewChange]);

  const mutation = useMutation({
    mutationFn: async (data: LineItemFormValues) => {
      const priced = data.kind === "priced" || data.kind === "alternate";
      const byRate = priced && data.pricing === "rate";
      const amount = priced ? parseFloat(data.amount) : 0;
      const payload = {
        jobId,
        kind: data.kind,
        section: data.section?.trim() || null,
        refs: data.refs?.trim() || null,
        category: priced ? data.category : "other",
        description: data.description,
        quantity: byRate ? parseFloat(data.quantity) : 1,
        unit: byRate ? data.unit : "lump",
        rate: byRate ? parseFloat(data.rate) : amount,
        amount,
        amountHigh: priced && showRange && data.amountHigh?.trim() ? parseFloat(data.amountHigh) : null,
        isChangeOrder: data.kind === "priced" ? data.isChangeOrder : false,
        changeOrderReason: data.kind === "priced" && data.isChangeOrder ? data.changeOrderReason : null,
        ...(confirmAgreedChange ? { confirmAgreedChange: true } : {}),
      };

      const url = isEdit ? `/api/line-items/${lineItem.id}` : "/api/line-items";
      const method = isEdit ? "PATCH" : "POST";
      const res = await apiRequest(method, url, payload);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/jobs", jobId, "line-items"] });
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      toast({
        title: isEdit ? "Item updated" : "Item added",
        description: `Line item has been ${isEdit ? "updated" : "added"} successfully.`,
      });
      onSuccess();
      onClose();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.body?.code === "pricing_agreed") {
        // The job's pricing became agreed since the page loaded; the banner and chooser take it from here.
        void queryClient.invalidateQueries({ queryKey: ["/api/jobs", jobId, "safeguards"] });
        toast({ title: "This job's pricing is agreed", description: String(error.body.error ?? ""), variant: "destructive" });
        onClose();
        return;
      }
      if (error instanceof ApiError && error.details) {
        Object.entries(error.details).forEach(([field, messages]) => {
          form.setError(field as keyof LineItemFormValues, {
            type: "server",
            message: Array.isArray(messages) ? messages[0] : String(messages),
          });
        });
        toast({
          title: "Please fix the errors below",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Error",
          description: error.message,
          variant: "destructive",
        });
      }
    },
  });

  const onSubmit = (data: LineItemFormValues) => {
    mutation.mutate(data);
  };

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col flex-1 min-h-0">
        <div className="space-y-4 overflow-y-auto flex-1 min-h-0 pr-1">
          <FormField
            control={form.control}
            name="kind"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Type</FormLabel>
                <Select onValueChange={field.onChange} value={field.value}>
                  <FormControl>
                    <SelectTrigger data-testid="select-line-kind">
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {LINE_ITEM_KINDS.map((value) => (
                      <SelectItem key={value} value={value}>{LINE_KIND_LABELS[value].label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{LINE_KIND_LABELS[kind].hint}</p>
                <FormMessage />
              </FormItem>
            )}
          />
          <div className="grid grid-cols-2 gap-4">
            <FormField
              control={form.control}
              name="section"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Section <span className="font-normal text-muted-foreground">(optional)</span></FormLabel>
                  <FormControl>
                    <Input placeholder="Paint: front of house" list="line-item-sections" {...field} data-testid="input-line-section" />
                  </FormControl>
                  <datalist id="line-item-sections">
                    {sections.map((name) => <option key={name} value={name} />)}
                  </datalist>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="refs"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Spec code <span className="font-normal text-muted-foreground">(optional)</span></FormLabel>
                  <FormControl>
                    <Input placeholder="P-01" {...field} data-testid="input-line-refs" />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>
          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Description</FormLabel>
                <FormControl>
                  <Textarea
                    rows={3}
                    placeholder={kind === "note" ? "PT-05 calls for removal of shop primers. Are we covering this?" : "Painted GWB, straight edge levelled, primer and 2 coats finish"}
                    {...field}
                    data-testid="input-line-description"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          {hasPrice && (
            <>
              <FormField
                control={form.control}
                name="pricing"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Price as</FormLabel>
                    <div className="grid grid-cols-2 gap-2" role="radiogroup">
                      {([["lump", "Lump sum"], ["rate", "Quantity × rate"]] as const).map(([value, label]) => (
                        <Button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={field.value === value}
                          variant={field.value === value ? "default" : "outline"}
                          onClick={() => field.onChange(value)}
                          data-testid={`button-pricing-${value}`}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                  </FormItem>
                )}
              />
              {pricing === "rate" && (
                <>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="category"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Category</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                              <SelectTrigger data-testid="select-line-category">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="materials">Materials</SelectItem>
                              <SelectItem value="labor">Labor</SelectItem>
                              <SelectItem value="square_footage">Square Footage</SelectItem>
                              <SelectItem value="other">Other</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="unit"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Unit</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                              <SelectTrigger data-testid="select-line-unit">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="hours">Hours</SelectItem>
                              <SelectItem value="each">Each</SelectItem>
                              <SelectItem value="sqft">Sq Ft</SelectItem>
                              <SelectItem value="gallon">Gallon</SelectItem>
                              <SelectItem value="linear_ft">Linear Ft</SelectItem>
                              <SelectItem value="flat">Flat Rate</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="quantity"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Quantity</FormLabel>
                          <FormControl>
                            <Input type="number" step="0.01" placeholder="10" {...field} data-testid="input-line-quantity" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="rate"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Rate ($)</FormLabel>
                          <FormControl>
                            <Input type="number" step="0.01" placeholder="45.00" {...field} data-testid="input-line-rate" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                </>
              )}
              <div className="grid grid-cols-2 gap-4">
                <FormField
                  control={form.control}
                  name="amount"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{showRange ? "From ($)" : "Amount ($)"}</FormLabel>
                      <FormControl>
                        <Input
                          type="number"
                          step="0.01"
                          placeholder="0.00"
                          readOnly={pricing === "rate"}
                          {...field}
                          data-testid="input-line-amount"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                {showRange && (
                  <FormField
                    control={form.control}
                    name="amountHigh"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>To ($)</FormLabel>
                        <FormControl>
                          <Input type="number" step="0.01" placeholder="0.00" {...field} data-testid="input-line-amount-high" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}
              </div>
              <div className="flex flex-row items-start space-x-3 space-y-0">
                <Checkbox
                  id="line-item-range"
                  checked={showRange}
                  onCheckedChange={(checked) => setShowRange(checked === true)}
                  data-testid="checkbox-price-range"
                />
                <label htmlFor="line-item-range" className="text-sm font-medium leading-none">
                  Price range (e.g. $6,000 – $8,000 depending on detail)
                </label>
              </div>
            </>
          )}
          {kind === "priced" && (
            <FormField
              control={form.control}
              name="isChangeOrder"
              render={({ field }) => (
                <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      data-testid="checkbox-change-order"
                    />
                  </FormControl>
                  <div className="space-y-1 leading-none">
                    <FormLabel>This is a change order</FormLabel>
                  </div>
                </FormItem>
              )}
            />
          )}
          {kind === "priced" && isChangeOrder && (
            <FormField
              control={form.control}
              name="changeOrderReason"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Change Order Reason</FormLabel>
                  <FormControl>
                    <Textarea placeholder="Reason for the change order" {...field} data-testid="input-change-order-reason" />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}
        </div>

        {savedTotal !== undefined && (
          <div
            className={`${sidebarOpen ? "lg:hidden" : ""} flex items-center justify-between rounded-lg border bg-muted/50 px-4 py-2.5 mt-4 shrink-0`}
            data-testid="banner-running-total"
          >
            <span className="text-sm text-muted-foreground">Running total</span>
            <span
              className={`text-base font-mono font-semibold transition-colors ${delta !== 0 ? "text-primary" : ""}`}
              data-testid="text-running-total"
            >
              {new Intl.NumberFormat("en-US", {
                style: "currency",
                currency: "USD",
                minimumFractionDigits: 2,
              }).format(runningTotal)}
            </span>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-4 shrink-0">
          <Button type="button" variant="outline" onClick={onClose} data-testid="button-cancel-line-item">
            Cancel
          </Button>
          <Button type="submit" disabled={mutation.isPending} data-testid="button-save-line-item">
            {mutation.isPending ? "Saving..." : isEdit ? "Update Item" : "Add Item"}
          </Button>
        </div>
      </form>
    </Form>
  );
}

export default function JobLineItems() {
  const { id } = useParams<{ id: string }>();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<LineItem | null>(null);
  const [previewInfo, setPreviewInfo] = useState<PreviewInfo | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    const saved = localStorage.getItem("job-line-items-sidebar-open");
    return saved === null ? true : saved === "true";
  });

  const { data: job, isLoading: jobLoading } = useQuery<JobWithClient>({
    queryKey: ["/api/jobs", id],
    enabled: !!id,
  });

  const { data: lineItems, isLoading: itemsLoading } = useQuery<LineItem[]>({
    queryKey: ["/api/jobs", id, "line-items"],
    enabled: !!id,
  });

  // Agreed pricing: every add, edit or delete of a non-change-order line asks
  // what the person means first, until they choose to change the agreed pricing.
  const { data: safeguards } = useQuery<JobSafeguards>({ queryKey: ["/api/jobs", id, "safeguards"], enabled: !!id });
  const agreedReasons = safeguards?.pricingAgreed ?? [];
  const [unlocked, setUnlocked] = useState(false);
  const [pendingAction, setPendingAction] = useState<AgreedAction | null>(null);
  const [startAsChangeOrder, setStartAsChangeOrder] = useState(false);
  const askFirst = agreedReasons.length > 0 && !unlocked;
  const newJobAtSite = () => setLocation(`/jobs?new=1&from=${id}`);
  const openForm = (item: LineItem | null, asChangeOrder = false) => {
    setEditingItem(item);
    setStartAsChangeOrder(asChangeOrder);
    setIsDialogOpen(true);
  };
  const runAction = (pending: AgreedAction, confirmed = unlocked) => {
    if (pending.action === "add") openForm(null);
    else if (pending.action === "edit") openForm(lineItems?.find((item) => item.id === pending.itemId) ?? null);
    else deleteMutation.mutate({ itemId: pending.itemId, confirmed });
  };
  const guarded = (pending: AgreedAction, item?: LineItem) => {
    if (askFirst && !item?.isChangeOrder) setPendingAction(pending);
    else runAction(pending);
  };

  const deleteMutation = useMutation({
    mutationFn: async ({ itemId, confirmed }: { itemId: string; confirmed: boolean }) => {
      const res = await apiRequest("DELETE", `/api/line-items/${itemId}${confirmed ? "?confirmAgreedChange=1" : ""}`);
      return res;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "line-items"] });
      toast({
        title: "Item deleted",
        description: "The line item has been removed.",
      });
    },
    onError: (error: Error) => {
      const agreed = error instanceof ApiError && error.body?.code === "pricing_agreed";
      if (agreed) void queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "safeguards"] });
      toast({
        title: agreed ? "This job's pricing is agreed" : "Error",
        description: agreed ? String((error as ApiError).body?.error ?? "") : error.message,
        variant: "destructive",
      });
    },
  });

  const formatCurrency = (amount: string | number | null | undefined) => {
    if (!amount) return "$0.00";
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
    }).format(Number(amount));
  };

  const CATEGORIES = [
    { key: "materials", label: "Materials" },
    { key: "labor", label: "Labor" },
    { key: "square_footage", label: "Square Footage" },
    { key: "other", label: "Other" },
  ] as const;

  // Alternates, included lines and notes don't add to the job's total.
  const countedItems = (lineItems ?? []).filter((item) => countsTowardTotal(item.kind));
  const savedTotal = countedItems.reduce((sum, item) => sum + Number(item.amount), 0);
  const sections = Array.from(new Set((lineItems ?? []).map((item) => item.section?.trim()).filter((name): name is string => !!name)));

  const reorderMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const res = await apiRequest("PUT", `/api/jobs/${id}/line-items/order`, { ids });
      return res.json();
    },
    onSuccess: (items: LineItem[]) => {
      queryClient.setQueryData(["/api/jobs", id, "line-items"], items);
    },
    onError: (error: Error) => {
      queryClient.invalidateQueries({ queryKey: ["/api/jobs", id, "line-items"] });
      toast({ title: "Couldn't move the item", description: error.message, variant: "destructive" });
    },
  });

  const moveItem = (index: number, offset: -1 | 1) => {
    if (!lineItems) return;
    const ids = lineItems.map((item) => item.id);
    const target = index + offset;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    reorderMutation.mutate(ids);
  };

  const priceText = (item: LineItem) => {
    if (item.kind === "included") return "Included";
    if (item.kind === "note") return "—";
    return item.amountHigh ? `${formatCurrency(item.amount)} – ${formatCurrency(item.amountHigh)}` : formatCurrency(item.amount);
  };

  const savedByCategory = countedItems.reduce<Record<string, number>>(
    (acc, item) => {
      if (!item.isChangeOrder) {
        const key = item.category as string;
        acc[key] = (acc[key] || 0) + Number(item.amount);
      }
      return acc;
    },
    {}
  );

  const changeOrderTotal =
    countedItems
      .filter((item) => item.isChangeOrder)
      .reduce((sum, item) => sum + Number(item.amount), 0);

  const previewDelta = previewInfo?.delta ?? 0;
  const total = savedTotal + previewDelta;

  const isLoading = jobLoading || itemsLoading;

  if (isLoading) {
    return (
      <div className="p-6 max-w-5xl mx-auto">
        <div className="flex gap-4 mb-6">
          <Skeleton className="h-10 w-10" />
          <div className="space-y-2">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-32" />
          </div>
        </div>
        <Card>
          <CardContent className="pt-6">
            <div className="space-y-4">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-16 w-full" />
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!job) {
    return (
      <div className="p-6 max-w-5xl mx-auto">
        <div className="text-center py-12">
          <Ruler className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
          <h2 className="text-xl font-medium">Job not found</h2>
          <Button onClick={() => setLocation("/jobs")} className="mt-4" data-testid="button-back-to-jobs">
            Back to Jobs
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4">
          <Button variant="ghost" size="icon" onClick={() => setLocation("/jobs")} data-testid="button-back">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="text-3xl font-semibold">{job.title}</h1>
            <p className="text-muted-foreground mt-1">
              Line items for {job.client?.name}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link href={`/jobs/${id}/estimate`} data-testid="button-open-estimate">
              <FileDown className="h-4 w-4 mr-2" />
              Estimate
            </Link>
          </Button>
          <Button variant="outline" asChild>
            <a href={`/invoices/new?jobId=${id}${safeguards && safeguards.invoices.length === 0 ? "&stage=deposit" : ""}`} data-testid="button-create-invoice-from-items">
              <FileText className="h-4 w-4 mr-2" />
              {safeguards && safeguards.invoices.length === 0 ? "Create deposit invoice" : "Create Invoice"}
            </a>
          </Button>
          <Dialog open={isDialogOpen} onOpenChange={(open) => {
            setIsDialogOpen(open);
            if (!open) {
              setEditingItem(null);
              setPreviewInfo(null);
            }
          }}>
            <Button data-testid="button-add-line-item" onClick={() => guarded({ action: "add" })}>
              <Plus className="h-4 w-4 mr-2" />
              Add Item
            </Button>
            <DialogContent className="max-w-md !flex flex-col max-h-[90dvh] overflow-hidden">
              <DialogHeader className="shrink-0">
                <DialogTitle>{editingItem ? "Edit Line Item" : "Add Line Item"}</DialogTitle>
              </DialogHeader>
              <LineItemForm
                jobId={id!}
                lineItem={editingItem || undefined}
                sections={sections}
                onSuccess={() => {}}
                onClose={() => {
                  setIsDialogOpen(false);
                  setEditingItem(null);
                  setPreviewInfo(null);
                }}
                onPreviewChange={setPreviewInfo}
                savedTotal={savedTotal}
                sidebarOpen={sidebarOpen}
                confirmAgreedChange={unlocked}
                startAsChangeOrder={startAsChangeOrder}
              />
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {agreedReasons.length > 0 && <AgreedPricingBanner jobTitle={job.title} reasons={agreedReasons} unlocked={unlocked} onNewJob={newJobAtSite} />}
      <AgreedPricingChooser
        pending={pendingAction}
        jobTitle={job.title}
        reasons={agreedReasons}
        onNewJob={newJobAtSite}
        onChangeOrder={() => { setPendingAction(null); openForm(null, true); }}
        onChangeAgreed={() => { const pending = pendingAction; setPendingAction(null); setUnlocked(true); if (pending) runAction(pending, true); }}
        onCancel={() => setPendingAction(null)}
      />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Ruler className="h-5 w-5" />
                Pricing Breakdown
                {lineItems && (
                  <Badge variant="secondary" className="ml-2">
                    {lineItems.length} items
                  </Badge>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!lineItems || lineItems.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center">
                  <Ruler className="h-12 w-12 text-muted-foreground mb-4" />
                  <h3 className="font-medium text-lg">No line items yet</h3>
                  <p className="text-muted-foreground mt-1 mb-4">
                    Add materials, labor, and other costs
                  </p>
                  <Button onClick={() => setIsDialogOpen(true)} data-testid="button-add-first-item">
                    <Plus className="h-4 w-4 mr-2" />
                    Add Item
                  </Button>
                </div>
              ) : (
                <div className="rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Description</TableHead>
                        <TableHead className="w-24">Qty</TableHead>
                        <TableHead className="w-28">Rate</TableHead>
                        <TableHead className="w-28 text-right">Amount</TableHead>
                        <TableHead className="w-12"></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {lineItems.map((item, index) => {
                        const section = item.section?.trim() || null;
                        const startsSection = section !== null && section !== (lineItems[index - 1]?.section?.trim() || null);
                        const byRate = Number(item.quantity) > 0 && item.unit !== "lump" && item.kind !== "included" && item.kind !== "note";
                        return [
                          startsSection && (
                            <TableRow key={`section-${item.id}`} className="hover:bg-transparent" data-testid={`row-section-${index}`}>
                              <TableCell colSpan={5} className="pt-4 pb-1 text-xs font-bold uppercase tracking-wide text-muted-foreground">
                                {section}
                              </TableCell>
                            </TableRow>
                          ),
                          <TableRow key={item.id} className="hover-elevate" data-testid={`row-line-item-${item.id}`}>
                          <TableCell>
                            <div className="flex flex-col gap-1">
                              <span className={`whitespace-pre-line ${item.kind === "note" ? "italic text-muted-foreground" : "font-medium"}`}>
                                {item.refs && <span className="font-mono text-xs mr-2 text-muted-foreground">{item.refs}</span>}
                                {item.description}
                              </span>
                              <div className="flex gap-1">
                                {item.kind !== "note" && item.kind !== "included" && (
                                  <Badge variant="secondary" className="text-xs">
                                    {item.category.replace("_", " ")}
                                  </Badge>
                                )}
                                {item.kind !== "priced" && (
                                  <Badge variant="outline" className="text-xs" data-testid={`badge-kind-${item.id}`}>
                                    {LINE_KIND_LABELS[item.kind as LineItemKind]?.label.split(",")[0] ?? item.kind}
                                  </Badge>
                                )}
                                {item.isChangeOrder && (
                                  <Badge variant="outline" className="text-xs">
                                    Change Order
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            {byRate ? `${Number(item.quantity)} ${item.unit}` : item.kind === "priced" || item.kind === "alternate" ? "Lump sum" : "—"}
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            {byRate ? formatCurrency(item.rate) : ""}
                          </TableCell>
                          <TableCell className={`text-right font-mono font-medium whitespace-nowrap ${item.kind === "alternate" ? "text-muted-foreground" : ""}`} data-testid={`text-line-price-${item.id}`}>
                            {priceText(item)}
                          </TableCell>
                          <TableCell>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" data-testid={`button-item-actions-${item.id}`}>
                                  <MoreHorizontal className="h-4 w-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() => guarded({ action: "edit", itemId: item.id }, item)}
                                  data-testid={`button-edit-item-${item.id}`}
                                >
                                  <Edit className="h-4 w-4 mr-2" />
                                  Edit
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={index === 0 || reorderMutation.isPending}
                                  onClick={() => moveItem(index, -1)}
                                  data-testid={`button-move-up-${item.id}`}
                                >
                                  <ArrowUp className="h-4 w-4 mr-2" />
                                  Move up
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={index === lineItems.length - 1 || reorderMutation.isPending}
                                  onClick={() => moveItem(index, 1)}
                                  data-testid={`button-move-down-${item.id}`}
                                >
                                  <ArrowDown className="h-4 w-4 mr-2" />
                                  Move down
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onClick={() => guarded({ action: "delete", itemId: item.id }, item)}
                                  className="text-destructive"
                                  data-testid={`button-delete-item-${item.id}`}
                                >
                                  <Trash2 className="h-4 w-4 mr-2" />
                                  Delete
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </TableRow>,
                        ];
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="hidden lg:block">
          <Card className="sticky top-6">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
              <CardTitle>Job Summary</CardTitle>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setSidebarOpen((prev) => {
                  const next = !prev;
                  localStorage.setItem("job-line-items-sidebar-open", String(next));
                  return next;
                })}
                data-testid="button-toggle-sidebar"
                title={sidebarOpen ? "Collapse summary" : "Expand summary"}
                className="h-8 w-8 -mr-1"
              >
                {sidebarOpen ? (
                  <PanelRightClose className="h-4 w-4" />
                ) : (
                  <PanelRightOpen className="h-4 w-4" />
                )}
              </Button>
            </CardHeader>
            {sidebarOpen && <CardContent>
              <div className="space-y-2">
                {CATEGORIES.map(({ key, label }) => {
                  const saved = savedByCategory[key] || 0;
                  const isActiveCategory =
                    previewInfo &&
                    !previewInfo.isChangeOrder &&
                    previewInfo.category === key;
                  const preview = isActiveCategory ? previewInfo!.delta : 0;
                  const displayAmount = saved + preview;
                  if (displayAmount === 0 && !isActiveCategory) return null;
                  return (
                    <div
                      key={key}
                      className={`flex justify-between text-sm rounded px-1 -mx-1 transition-colors ${
                        isActiveCategory && previewInfo!.delta !== 0
                          ? "bg-primary/8"
                          : ""
                      }`}
                      data-testid={`row-category-${key}`}
                    >
                      <span className={`text-muted-foreground ${isActiveCategory && previewInfo!.delta !== 0 ? "text-primary" : ""}`}>
                        {label}
                        {isActiveCategory && previewInfo!.delta !== 0 && (
                          <span className="text-xs italic ml-1">(in progress)</span>
                        )}
                      </span>
                      <span className={`font-mono ${isActiveCategory && previewInfo!.delta !== 0 ? "text-primary" : ""}`}>
                        {formatCurrency(displayAmount)}
                      </span>
                    </div>
                  );
                })}

                {(() => {
                  const isChangeOrderPreview = previewInfo?.isChangeOrder && previewInfo.delta !== 0;
                  const displayChangeOrder = changeOrderTotal + (isChangeOrderPreview ? previewInfo!.delta : 0);
                  if (displayChangeOrder === 0 && !isChangeOrderPreview) return null;
                  return (
                    <div
                      className={`flex justify-between text-sm rounded px-1 -mx-1 transition-colors ${
                        isChangeOrderPreview ? "bg-primary/8" : ""
                      }`}
                      data-testid="row-category-change-orders"
                    >
                      <span className={`text-muted-foreground ${isChangeOrderPreview ? "text-primary" : ""}`}>
                        Change Orders
                        {isChangeOrderPreview && (
                          <span className="text-xs italic ml-1">(in progress)</span>
                        )}
                      </span>
                      <span className={`font-mono ${isChangeOrderPreview ? "text-primary" : ""}`}>
                        {formatCurrency(displayChangeOrder)}
                      </span>
                    </div>
                  );
                })()}

                <div className="border-t pt-3 mt-1">
                  <div className="flex justify-between font-medium">
                    <span>Total</span>
                    <span
                      className={`text-xl font-mono transition-colors ${previewDelta !== 0 ? "text-primary" : ""}`}
                      data-testid="text-job-total"
                    >
                      {formatCurrency(total)}
                    </span>
                  </div>
                  {previewDelta !== 0 && (
                    <p className="text-xs text-muted-foreground mt-1 italic" data-testid="text-preview-hint">
                      Preview — save to confirm
                    </p>
                  )}
                </div>
              </div>

              {job.squareFootage && (
                <div className="mt-6 pt-4 border-t">
                  <div className="text-sm text-muted-foreground mb-1">Square Footage</div>
                  <div className="font-mono text-lg">{Number(job.squareFootage).toLocaleString()} sq ft</div>
                  {total > 0 && (
                    <div className="text-sm text-muted-foreground mt-1">
                      {formatCurrency(total / Number(job.squareFootage))} / sq ft
                    </div>
                  )}
                </div>
              )}
            </CardContent>}
          </Card>
        </div>
      </div>
    </div>
  );
}
