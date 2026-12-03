import { createRequire } from "node:module";
import { createLinkToken, exchangePublicToken, getAccountInfo, getBalance, getTransactions, isPlaidConfigured } from "./plaid";
import { seedDemoData } from "./seed";
import { addCalendarDays, businessDay, calendarDay, parseCalendarDay, workweekOf } from "./business-time";
import { estimatedPayForHours, hourlyRateFromDayRate } from "@shared/pay-rates";
import { invoiceRecipients } from "@shared/client-emails";
import { LINE_ITEM_STATUSES, lineItemProgress } from "@shared/line-item-status";
import { invoicePrefixFromCompanyName, isDerivedInvoicePrefix } from "@shared/invoice-prefix";
import { invoiceAssistantRequestSchema } from "@shared/invoice-assistant";
import { assistantErrorMessage, claudeCredentialsMissing, invoiceAssistantConfigured, runAssistantTurn, startEventStream } from "./invoice-assistant";
import { proofreadRequestSchema } from "@shared/invoice-proofread";
import { proofreadErrorMessage, proofreadFields } from "./invoice-proofread";
import { isReceiptMediaType, receiptScanErrorMessage, scanReceipt } from "./receipt-scan";
import { RECEIPT_MAX_BYTES } from "@shared/receipt-scan";
import { applyResendEvent, latestDeliveries, listDeliveries, refreshDeliveries, verifyResendSignature } from "./email-delivery";
import { registerNoteRoutes } from "./notes";
import { registerScheduleEntryRoutes, scheduleEntriesByDay } from "./schedule-entries";
import { registerEstimateRoutes } from "./estimates";
import { registerSetupRoutes, requireSetup } from "./setup";
import { alreadyInvoicedMessage, jobInvoices, lookalikeJobs, pricingAgreedMessage, pricingAgreedReasons } from "./safeguards";
import { jobBilling, stageSnapshot, StageError, type StageSnapshot } from "./invoice-billing";
import type Stripe from "stripe";
import { openPaymentDiscrepancies, reconcileWithStripe } from "./stripe-reconcile";
import { describeUnmatched, unmatchedManualPayments } from "./bank-match";
import { applyCheckoutOutcome, applyStripeEvent, createCheckoutSession, markStripeEvent, outcomeForSession, parseStripeEvent, processingAmount, recordStripeEvent, retrieveCheckoutSession, stripeEnabled, StripeWebhookError } from "./stripe-payments";
import { statusForBalance } from "@shared/invoice-status";
import { paymentInstructionsFor } from "@shared/payment-instructions";
import { ensurePayToken, getAppBaseUrl } from "./email";
import { INVOICE_STAGES, isStaged, stageBasisSchema, type InvoiceStage, type StageBasis } from "@jobsoxo/staged-billing";
import { checkSetupCode, setupCodeRequired } from "./setup-code";
import { inviteEmployeeToGusto, removeEmployeeEverywhere, resendGustoInvitation, takeOverGustoOnboarding, unlinkGustoEmployee } from "./gusto-employee-invite";
import { GustoConfigurationError, GustoProviderError } from "./gusto-client";
import { COMPANY_FIELD_LABELS, REQUIRED_COMPANY_FIELDS, isCompanyFieldFilled } from "@shared/company-setup";
// Function declaration (not const) so it's hoisted and immune to TDZ in circular-dep scenarios.
// import.meta.url is valid in ESM (dev/tsx) but undefined in CJS bundles (production build).
// Falls back to process.cwd() path so createRequire can still resolve node_modules.
function _require(id: string): any {
  const req = createRequire(
    (typeof import.meta !== "undefined" && import.meta.url)
      ? import.meta.url
      : `file://${process.cwd()}/server.js`
  );
  return req(id);
}
import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { sendDashboardReminder } from "./dashboard-reminders";
import { db } from "./db";
import { 
  clients, jobs, invoices, lineItems, payments, employees, employeeAssignments, timeEntries, users, changeOrders, plaidTransactions,
  insertClientSchema, insertJobSchema, insertLineItemSchema, updateLineItemSchema, insertInvoiceSchema,
  insertPaymentSchema, insertEmployeeSchema, insertTimeEntrySchema, insertSettingsSchema,
  insertPayrollRecordSchema, insertChangeOrderSchema, insertJobMaterialSchema,
  insertPayrollWorksheetSchema, updatePayrollWorksheetSchema, confirmPayrollWorksheetSchema
} from "@shared/schema";
import { z } from "zod";
import { sendInvoiceEmail, processOverdueReminders, sendPasswordResetEmail, sendDirectDepositEmail } from "./email";
import bcrypt from "bcryptjs";
import { passport, setupOAuthStrategies, getEnabledProviders, callbackUrl } from "./oauth";
import {
  buildGmailAuthUrl, exchangeGmailCode, getGmailCallbackUrl,
  isUserGmailConnected, getUserGmailEmail, fetchUserGmailInbox, revokeUserGmailToken,
  fetchGmailLabelsForUser,
} from "./gmail";
import { getLastInboxSyncTime, getNextInboxSyncTime, syncInboxForConnectedUsers } from "./scheduler";
import { syncPlaidTransactionsForUser } from "./plaid-sync";
import { handleInboundSms, twimlReply } from "./sms";
import { sendChangeOrderEmail } from "./email";
import twilio from "twilio";
import {
  AddressLookupRateLimitError,
  getAddressDetailsForUser,
  searchAddressesForUser,
} from "./address-autocomplete";
import { parseDocumentText } from "./document-parser";
import {
  buildGoogleDocsAuthUrl,
  exchangeGoogleDocsCode,
  getGoogleDocsPublicBaseUrl,
  getGoogleDocForInvoice,
  getUserGoogleDocsEmail,
  isUserGoogleDocsConnected,
  listGoogleDocs,
  parseGoogleDocText,
} from "./google-docs";
import { inArray, eq, sql, desc } from "drizzle-orm";
import { registerGustoRoutes } from "./gusto-routes";

function parseNumeric(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return parseFloat(value) || 0;
  return 0;
}

function badRequest(res: Response, err: z.ZodError) {
  return res.status(400).json({ error: "Invalid request data", details: err.flatten().fieldErrors });
}

type GustoDeduction = { label: string; amount: number; category?: string; gustoCode?: string };

/** Calculates monetary worksheet fields in cents so client-provided totals are never trusted. */
export function calculatePayrollWorksheetTotals(
  daysWorked: string | number,
  dailyGross: string | number,
  deductions: GustoDeduction[],
) {
  const grossCents = Math.round(Number(daysWorked) * Number(dailyGross) * 100);
  const deductionsCents = deductions.reduce((total, deduction) =>
    total + Math.round(Number(deduction.amount) * 100), 0);
  return {
    grossPay: (grossCents / 100).toFixed(2),
    totalDeductions: (deductionsCents / 100).toFixed(2),
    netPay: (Math.max(0, grossCents - deductionsCents) / 100).toFixed(2),
  };
}

function worksheetDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function validWorksheetPeriod(periodStart: Date, periodEnd: Date): boolean {
  return periodStart.getTime() <= periodEnd.getTime();
}

// An invoice is paid only when money has actually come in and covers the
// total. A $0 balance with nothing paid (an empty or $0 draft) is not paid;
// an invoice wrongly left "paid" with no payments goes back to draft.
export { statusForBalance };

async function recalcInvoiceTotals(invoiceId: string): Promise<void> {
  const invoice = await storage.getInvoice(invoiceId);
  if (!invoice) return;
  const allLineItems = await db.select().from(lineItems).where(eq(lineItems.invoiceId, invoiceId));
  const lineItemsSubtotal = allLineItems.reduce((s, i) => s + Number(i.amount), 0);
  const approvedCOs = await db.select().from(changeOrders)
    .where(eq(changeOrders.invoiceId, invoiceId));
  // On a deposit, progress or final invoice, approved change orders raise the
  // job's contract and are billed by the next stage (server/invoice-billing.ts),
  // so they don't change this invoice's own amount.
  const coSubtotal = isStaged(invoice.stage) ? 0 : approvedCOs
    .filter((co) => co.status === "approved")
    .reduce((s, co) => s + Number(co.amount), 0);
  const newSubtotal = lineItemsSubtotal + coSubtotal;
  const taxRate = Number(invoice.taxRate) || 0;
  const newTax = newSubtotal * (taxRate / 100);
  const newTotal = newSubtotal + newTax;
  const alreadyPaid = Number(invoice.amountPaid) || 0;
  const newBalance = newTotal - alreadyPaid;
  const newStatus = statusForBalance(invoice.status, newBalance, alreadyPaid);
  await storage.updateInvoice(invoiceId, {
    subtotal: String(newSubtotal),
    taxAmount: String(newTax),
    total: String(newTotal),
    balance: String(Math.max(0, newBalance)),
    status: newStatus,
  });
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // Initialize passport (no session serialization — we manage sessions ourselves)
  app.use(passport.initialize());
  setupOAuthStrategies();

  // Auth — public routes (no requireAuth)
  app.get("/api/auth/setup-status", async (_req, res) => {
    try {
      const [existing] = await db.select().from(users).limit(1);
      res.json({ needsSetup: !existing, setupCodeRequired: !existing && setupCodeRequired() });
    } catch (error) {
      res.status(500).json({ error: "Failed to check setup status" });
    }
  });

  // Usernames are trimmed; an email-style username is also saved as the
  // account email so password reset can reach it.
  function newUserIdentity(rawUsername: unknown): { username: string; email?: string } | null {
    if (typeof rawUsername !== "string" || !rawUsername.trim()) return null;
    const username = rawUsername.trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username) ? { username, email: username } : { username };
  }

  function validatePassword(password: string): string | null {
    if (password.length < 10) return "Password must be at least 10 characters";
    if (!/[A-Z]/.test(password)) return "Password must contain an uppercase letter";
    if (!/[a-z]/.test(password)) return "Password must contain a lowercase letter";
    if (!/[^A-Za-z0-9]/.test(password)) return "Password must contain a special character";
    return null;
  }

  // First-time setup — creates the admin account (only when no users exist)
  app.post("/api/auth/register", async (req, res) => {
    try {
      const [existing] = await db.select().from(users).limit(1);
      if (existing) {
        return res.status(403).json({ error: "Setup already complete" });
      }
      const codeCheck = checkSetupCode(req.body?.setupCode);
      if (codeCheck === "not_configured") {
        return res.status(403).json({ error: "Setup is locked. Set SETUP_CODE in the server environment, then enter it here." });
      }
      if (codeCheck === "invalid") {
        return res.status(403).json({ error: "Incorrect setup code" });
      }
      const { password } = req.body;
      const identity = newUserIdentity(req.body.username);
      if (!identity || !password) {
        return res.status(400).json({ error: "Username and password required" });
      }
      const pwErr = validatePassword(password);
      if (pwErr) return res.status(400).json({ error: pwErr });
      const hash = await bcrypt.hash(password, 10);
      const user = await storage.createUser({ ...identity, password: hash, isAdmin: true });
      req.session.userId = user.id;
      res.status(201).json({ id: user.id, username: user.username, isAdmin: user.isAdmin });
    } catch (error) {
      console.error("Register error:", error);
      res.status(500).json({ error: "Failed to create account" });
    }
  });

  // Invite-based signup — requires a valid unused invite code
  app.post("/api/auth/signup", async (req, res) => {
    try {
      const { password, inviteCode } = req.body;
      const identity = newUserIdentity(req.body.username);
      if (!identity || !password || !inviteCode) {
        return res.status(400).json({ error: "Username, password, and invite code are required" });
      }
      const pwErr = validatePassword(password);
      if (pwErr) return res.status(400).json({ error: pwErr });
      const invite = await storage.getInviteByCode(inviteCode.trim().toUpperCase());
      if (!invite) return res.status(400).json({ error: "Invalid invite code" });
      if (invite.usedAt) return res.status(400).json({ error: "This invite code has already been used" });
      // Sign-in ignores case, so "Bob" and "bob" can't both exist.
      if (await storage.getUserByUsernameOrEmail(identity.username)) {
        return res.status(409).json({ error: "Username already taken" });
      }
      const hash = await bcrypt.hash(password, 10);
      const user = await storage.createUser({ ...identity, password: hash, isAdmin: false });
      await storage.markInviteUsed(invite.code, user.id);
      req.session.userId = user.id;
      res.status(201).json({ id: user.id, username: user.username, isAdmin: user.isAdmin });
    } catch (error: any) {
      if (error?.code === "23505") return res.status(409).json({ error: "Username already taken" });
      console.error("Signup error:", error);
      res.status(500).json({ error: "Failed to create account" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      if (typeof username !== "string" || !username.trim() || typeof password !== "string" || !password) {
        return res.status(400).json({ error: "Username and password required" });
      }
      const user = await storage.getUserByUsernameOrEmail(username);
      if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(401).json({ error: "Invalid username or password" });
      }
      req.session.userId = user.id;
      // Same shape as /api/auth/me: the client stores this as the signed-in user.
      res.json({ id: user.id, username: user.username, displayName: user.displayName, isAdmin: user.isAdmin });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Failed to log in" });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => {
      res.json({ success: true });
    });
  });

  app.get("/api/auth/me", async (req, res) => {
    try {
      if (!req.session.userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      let user = await storage.getUser(req.session.userId);
      if (!user) {
        return res.status(401).json({ error: "User not found" });
      }
      // Self-heal: if no admin exists yet (e.g. after first migration), promote current user
      if (!user.isAdmin) {
        const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(users).where(eq(users.isAdmin, true));
        if (Number(count) === 0) {
          await db.update(users).set({ isAdmin: true }).where(eq(users.id, user.id));
          user = { ...user, isAdmin: true };
        }
      }
      res.json({ id: user.id, username: user.username, displayName: user.displayName, isAdmin: user.isAdmin });
    } catch (error) {
      res.status(500).json({ error: "Failed to get user" });
    }
  });

  app.patch("/api/auth/profile", requireAuth, async (req, res) => {
    try {
      const { displayName } = req.body;
      if (typeof displayName !== "string") return res.status(400).json({ error: "displayName must be a string" });
      const user = await storage.updateUserDisplayName(req.session.userId as string, displayName.trim());
      res.json({ id: user.id, username: user.username, displayName: user.displayName, isAdmin: user.isAdmin });
    } catch (error) {
      console.error("Update profile error:", error);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });

  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { username } = req.body;
      if (typeof username !== "string" || !username.trim()) return res.status(400).json({ error: "Username or email required" });

      const user = await storage.getUserByUsernameOrEmail(username);
      // Always respond the same way to prevent username enumeration
      if (!user || !user.email) {
        return res.json({ message: "If that account exists and has an email on file, a reset link has been sent." });
      }

      const token = crypto.randomUUID();
      const expiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
      await storage.setResetToken(user.id, token, expiry);

      const protocol = req.headers["x-forwarded-proto"] || "http";
      const host = req.headers.host;
      const resetLink = `${protocol}://${host}/reset-password?token=${token}`;

      await sendPasswordResetEmail(user.email, user.username, resetLink, {
        apiKey: process.env.RESEND_API_KEY,
        provider: "resend",
      });

      res.json({ message: "If that account exists and has an email on file, a reset link has been sent." });
    } catch (error) {
      console.error("Forgot password error:", error);
      res.status(500).json({ error: "Failed to process request" });
    }
  });

  app.get("/api/auth/verify-reset-token", async (req, res) => {
    try {
      const { token } = req.query as { token: string };
      if (!token) return res.status(400).json({ error: "Token required" });

      const user = await storage.getUserByResetToken(token);
      if (!user || !user.resetTokenExpiry || new Date(user.resetTokenExpiry) < new Date()) {
        return res.status(400).json({ error: "Invalid or expired reset link" });
      }
      res.json({ valid: true, username: user.username });
    } catch (error) {
      res.status(500).json({ error: "Failed to verify token" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, password } = req.body;
      if (!token || !password) return res.status(400).json({ error: "Token and password required" });

      const user = await storage.getUserByResetToken(token);
      if (!user || !user.resetTokenExpiry || new Date(user.resetTokenExpiry) < new Date()) {
        return res.status(400).json({ error: "Invalid or expired reset link" });
      }

      if (password.length < 10) return res.status(400).json({ error: "Password must be at least 10 characters" });
      if (!/[A-Z]/.test(password)) return res.status(400).json({ error: "Password must contain an uppercase letter" });
      if (!/[a-z]/.test(password)) return res.status(400).json({ error: "Password must contain a lowercase letter" });
      if (!/[^A-Za-z0-9]/.test(password)) return res.status(400).json({ error: "Password must contain a special character" });

      const hash = await bcrypt.hash(password, 10);
      await storage.updateUserPassword(user.id, hash);
      await storage.clearResetToken(user.id);

      res.json({ message: "Password updated successfully" });
    } catch (error) {
      console.error("Reset password error:", error);
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // ── OAuth social login routes (public) ────────────────────────────────────

  // Which providers are currently configured
  app.get("/api/auth/providers", (_req, res) => {
    res.json(getEnabledProviders());
  });

  // Diagnostic: show the callback URLs this server will use for OAuth
  app.get("/api/auth/callback-urls", (req, res) => {
    const base = getPublicBase(req);
    res.json({
      base,
      google: `${base}/api/auth/google/callback`,
      yahoo: `${base}/api/auth/yahoo/callback`,
      microsoft: `${base}/api/auth/microsoft/callback`,
      apple: `${base}/api/auth/apple/callback`,
    });
  });

  // Helper: finish OAuth flow — set session and redirect
  function oauthSuccess(req: Request, res: Response, user: { id: string }) {
    req.session.userId = user.id;
    req.session.save(() => res.redirect("/"));
  }
  function oauthFail(res: Response) {
    return res.redirect("/?oauth_error=1");
  }

  // Helper: derive the public base URL from the request
  function getPublicBase(req: Request): string {
    const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0].trim() ?? req.protocol;
    const host = (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0].trim() ?? req.headers.host ?? "localhost:5000";
    return `${proto}://${host}`;
  }

  // Google
  app.get("/api/auth/google", (req, res, next) => {
    if (!getEnabledProviders().google) return oauthFail(res);
    const cb = `${getPublicBase(req)}/api/auth/google/callback`;
    console.log(`[oauth] Google → callbackURL: ${cb}`);
    passport.authenticate("google", { scope: ["profile", "email"], session: false, callbackURL: cb } as any)(req, res, next);
  });
  app.get("/api/auth/google/callback", (req, res, next) => {
    const cb = `${getPublicBase(req)}/api/auth/google/callback`;
    passport.authenticate("google", { session: false, callbackURL: cb } as any, (err: any, user: any) => {
      if (err || !user) {
        console.error("[oauth] Google callback failed:", err?.message || err);
        return oauthFail(res);
      }
      oauthSuccess(req, res, user);
    })(req, res, next);
  });

  // Microsoft / Outlook
  app.get("/api/auth/microsoft", (req, res, next) => {
    if (!getEnabledProviders().microsoft) return oauthFail(res);
    const cb = `${getPublicBase(req)}/api/auth/microsoft/callback`;
    passport.authenticate("microsoft", { session: false, callbackURL: cb } as any)(req, res, next);
  });
  app.get("/api/auth/microsoft/callback", (req, res, next) => {
    const cb = `${getPublicBase(req)}/api/auth/microsoft/callback`;
    passport.authenticate("microsoft", { session: false, callbackURL: cb } as any, (err: any, user: any) => {
      if (err || !user) return oauthFail(res);
      oauthSuccess(req, res, user);
    })(req, res, next);
  });

  // Apple — callback is POST (Apple spec)
  app.get("/api/auth/apple", (req, res, next) => {
    if (!getEnabledProviders().apple) return oauthFail(res);
    const cb = `${getPublicBase(req)}/api/auth/apple/callback`;
    passport.authenticate("apple", { session: false, callbackURL: cb } as any)(req, res, next);
  });
  app.post("/api/auth/apple/callback", (req, res, next) => {
    const cb = `${getPublicBase(req)}/api/auth/apple/callback`;
    passport.authenticate("apple", { session: false, callbackURL: cb } as any, (err: any, user: any) => {
      if (err || !user) return oauthFail(res);
      oauthSuccess(req, res, user);
    })(req, res, next);
  });

  // Yahoo
  app.get("/api/auth/yahoo", (req, res, next) => {
    if (!getEnabledProviders().yahoo) return oauthFail(res);
    const cb = `${getPublicBase(req)}/api/auth/yahoo/callback`;
    console.log(`[oauth] Yahoo → callbackURL: ${cb}`);
    passport.authenticate("yahoo", { session: false, callbackURL: cb } as any)(req, res, next);
  });
  app.get("/api/auth/yahoo/callback", (req, res, next) => {
    const cb = `${getPublicBase(req)}/api/auth/yahoo/callback`;
    passport.authenticate("yahoo", { session: false, callbackURL: cb } as any, (err: any, user: any) => {
      if (err || !user) return oauthFail(res);
      oauthSuccess(req, res, user);
    })(req, res, next);
  });

  // ── SMS inbound webhook (public — Twilio posts here) ─────────────────────
  app.post("/api/sms/inbound", async (req, res) => {
    try {
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      if (!authToken) {
        console.error("SMS webhook: TWILIO_AUTH_TOKEN is not configured — rejecting request");
        res.status(403).type("text/xml").send(twimlReply("Service not configured"));
        return;
      }
      const sig = (req.headers["x-twilio-signature"] as string) || "";
      const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0].trim() ?? req.protocol;
      const host = (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0].trim() ?? req.headers.host ?? "localhost:5000";
      const url = `${proto}://${host}${req.originalUrl}`;
      const isValid = twilio.validateRequest(authToken, sig, url, req.body as Record<string, string>);
      if (!isValid) {
        res.status(403).type("text/xml").send(twimlReply("Forbidden"));
        return;
      }
      const from: string = req.body?.From ?? "";
      const body: string = req.body?.Body ?? "";
      if (!from) {
        res.type("text/xml").send(twimlReply("Missing sender"));
        return;
      }
      const reply = await handleInboundSms(from, body);
      res.type("text/xml").send(reply);
    } catch (error) {
      console.error("SMS inbound error:", error);
      res.type("text/xml").send(twimlReply("An error occurred. Please try again."));
    }
  });

  // ── Public pay-by-token routes ── registered BEFORE the auth middleware ──────

  async function resolvePayToken(token: string) {
    const [invoice] = await db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        clientId: invoices.clientId,
        status: invoices.status,
        balance: invoices.balance,
        total: invoices.total,
        amountPaid: invoices.amountPaid,
        dueDate: invoices.dueDate,
        stage: invoices.stage,
        stageNumber: invoices.stageNumber,
        contractTotal: invoices.contractTotal,
        previouslyInvoiced: invoices.previouslyInvoiced,
        previouslyPaid: invoices.previouslyPaid,
        payToken: invoices.payToken,
        payTokenExpiresAt: invoices.payTokenExpiresAt,
      })
      .from(invoices)
      .where(eq(invoices.payToken, token))
      .limit(1);
    return invoice ?? null;
  }

  app.get("/api/pay/:token", async (req, res) => {
    try {
      const invoice = await resolvePayToken(req.params.token);
      if (!invoice) {
        return res.status(404).json({ error: "Payment link not found or expired" });
      }
      if (invoice.payTokenExpiresAt && new Date() > invoice.payTokenExpiresAt) {
        return res.status(410).json({ error: "Payment link has expired" });
      }

      const client = await storage.getClient(invoice.clientId);
      const settingsResult = await db.execute(
        sql`SELECT company_name, company_email, company_phone, payment_instructions FROM settings LIMIT 1`
      );
      const settingsRow = (settingsResult as any).rows?.[0] ?? null;

      res.json({
        invoiceNumber: invoice.invoiceNumber,
        balance: invoice.balance,
        total: invoice.total,
        amountPaid: invoice.amountPaid,
        dueDate: invoice.dueDate,
        status: invoice.status,
        stage: invoice.stage,
        stageNumber: invoice.stageNumber,
        contractTotal: invoice.contractTotal,
        previouslyInvoiced: invoice.previouslyInvoiced,
        previouslyPaid: invoice.previouslyPaid,
        clientName: client?.name ?? null,
        companyName: settingsRow?.company_name ?? null,
        companyEmail: settingsRow?.company_email ?? null,
        companyPhone: settingsRow?.company_phone ?? null,
        stripeEnabled: stripeEnabled(),
        processingAmount: (await processingAmount(invoice.id)).toFixed(2),
        paymentInstructions: paymentInstructionsFor({ paymentInstructions: settingsRow?.payment_instructions ?? null, companyName: settingsRow?.company_name ?? null }),
      });
    } catch (error) {
      console.error("Pay token lookup error:", error);
      res.status(500).json({ error: "Failed to load payment details" });
    }
  });

  // Create a Stripe Checkout session for the invoice and return the redirect URL
  app.post("/api/pay/:token/checkout", async (req, res) => {
    try {
      const stripeKey = process.env.STRIPE_SECRET_KEY;
      if (!stripeKey) {
        return res.status(503).json({ error: "Online payment is not configured for this account." });
      }

      const invoice = await resolvePayToken(req.params.token);
      if (!invoice) {
        return res.status(404).json({ error: "Payment link not found or expired" });
      }
      if (invoice.payTokenExpiresAt && new Date() > invoice.payTokenExpiresAt) {
        return res.status(410).json({ error: "Payment link has expired" });
      }

      const balanceCents = Math.round(Number(invoice.balance) * 100);
      if (balanceCents <= 0) {
        return res.status(400).json({ error: "Invoice is already fully paid." });
      }

      const settingsResult = await db.execute(
        sql`SELECT company_name FROM settings LIMIT 1`
      );
      const settingsRow = (settingsResult as any).rows?.[0] ?? null;
      const companyName: string = settingsRow?.company_name ?? "Your Company";

      const baseUrl = process.env.APP_URL?.replace(/\/$/, "") ?? `${req.protocol}://${req.get("host")}`;
      const successUrl = `${baseUrl}/pay/${req.params.token}?payment=success`;
      const cancelUrl = `${baseUrl}/pay/${req.params.token}`;

      const url = await createCheckoutSession(invoice, req.params.token, companyName, baseUrl);
      res.json({ url });
    } catch (error) {
      console.error("Stripe checkout error:", error);
      res.status(500).json({ error: "Failed to create checkout session" });
    }
  });

  // The pay page calls this on return from Checkout, so the client sees the
  // outcome at once instead of waiting for the webhook. Stripe is asked
  // directly; the session must belong to this link's invoice.
  app.post("/api/pay/:token/verify", async (req, res) => {
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return res.status(400).json({ error: "Missing checkout session" });
    if (!stripeEnabled()) return res.status(503).json({ error: "Online payment is not configured for this account." });
    try {
      const invoice = await resolvePayToken(req.params.token);
      if (!invoice) return res.status(404).json({ error: "Payment link not found or expired" });
      const session = await retrieveCheckoutSession(sessionId);
      if (session.metadata?.invoiceId !== invoice.id) return res.status(404).json({ error: "That payment isn't for this invoice." });
      const outcome = outcomeForSession(session);
      if (!outcome) return res.json({ outcome: "pending" });
      const result = await applyCheckoutOutcome(session, outcome);
      res.json({ outcome, applied: result.outcome ?? null });
    } catch (error) {
      console.error("Stripe verify error:", error);
      res.status(500).json({ error: "Couldn't confirm the payment with Stripe yet" });
    }
  });

  // ── Public employee bank-setup routes (token-authenticated, no session) ──────

  // Validate a direct deposit setup token and return employee info
  app.get("/api/employee-bank-setup/:token", async (req, res) => {
    try {
      const employee = await storage.getEmployeeByDirectDepositToken(req.params.token);
      if (!employee) return res.status(404).json({ error: "Setup link not found or already used" });
      const tokenExpiry = (employee as any).directDepositTokenExpiry;
      if (tokenExpiry && new Date() > new Date(tokenExpiry)) {
        return res.status(410).json({ error: "This setup link has expired. Ask your manager to send a new one." });
      }
      res.json({ employeeId: employee.id, employeeName: employee.name });
    } catch (error) {
      res.status(500).json({ error: "Failed to validate setup link" });
    }
  });

  // Create a Plaid link token for the employee self-service flow
  app.post("/api/employee-bank-setup/:token/link-token", async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.status(503).json({ error: "Plaid is not configured." });
      }
      const employee = await storage.getEmployeeByDirectDepositToken(req.params.token);
      if (!employee) return res.status(404).json({ error: "Setup link not found" });
      const tokenExpiry = (employee as any).directDepositTokenExpiry;
      if (tokenExpiry && new Date() > new Date(tokenExpiry)) {
        return res.status(410).json({ error: "Setup link has expired" });
      }
      const linkUserId = (employee as any).directDepositLinkUserId ?? "employee";
      const linkToken = await createLinkToken(linkUserId);
      res.json({ link_token: linkToken });
    } catch (error: any) {
      console.error("Employee link-token error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to create link token" });
    }
  });

  // Exchange Plaid public token for the employee (no session required)
  app.post("/api/employee-bank-setup/:token/exchange", async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.status(503).json({ error: "Plaid is not configured." });
      }
      const employee = await storage.getEmployeeByDirectDepositToken(req.params.token);
      if (!employee) return res.status(404).json({ error: "Setup link not found" });
      const tokenExpiry = (employee as any).directDepositTokenExpiry;
      if (tokenExpiry && new Date() > new Date(tokenExpiry)) {
        return res.status(410).json({ error: "Setup link has expired" });
      }

      const { publicToken } = req.body;
      if (!publicToken) return res.status(400).json({ error: "publicToken is required" });

      const linkUserId = (employee as any).directDepositLinkUserId;
      if (!linkUserId) return res.status(400).json({ error: "Setup link is missing user context" });

      const { accessToken, itemId } = await exchangePublicToken(publicToken);
      const accountInfo = await getAccountInfo(accessToken);

      // Replace any existing employee account
      const existing = await storage.getBankAccountByEntity(linkUserId, "employee", employee.id);
      if (existing) await storage.deleteBankAccount(existing.id);

      const bankAccount = await storage.createBankAccount({
        userId: linkUserId,
        entityType: "employee",
        entityId: employee.id,
        plaidItemId: itemId,
        plaidAccessToken: accessToken,
        plaidAccountId: accountInfo.accountId,
        institutionName: accountInfo.institutionName,
        accountName: accountInfo.accountName,
        accountMask: accountInfo.accountMask,
        accountType: accountInfo.accountType,
        routingNumber: accountInfo.routingNumber,
      });

      // Clear the token so it can't be reused
      await storage.clearEmployeeDirectDepositToken(employee.id);

      res.json({
        id: bankAccount.id,
        institutionName: bankAccount.institutionName,
        accountName: bankAccount.accountName,
        accountMask: bankAccount.accountMask,
        accountType: bankAccount.accountType,
        routingNumberMask: bankAccount.routingNumber ? `••••${bankAccount.routingNumber.slice(-4)}` : null,
      });
    } catch (error: any) {
      console.error("Employee exchange-token error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to connect bank account" });
    }
  });

  // Resend reports what happened to each email (delivered, bounced, ...).
  // Signed with RESEND_WEBHOOK_SECRET; no JobsOxo session.
  // Stripe tells us when an online payment completes or, for ACH, settles or
  // fails days later. Signed with STRIPE_WEBHOOK_SECRET over the raw body.
  // Store first, then act. Stripe redelivers anything not acknowledged, and
  // may deliver the same event twice; a processed event id is a no-op, and a
  // stored event whose processing failed is processed again on redelivery.
  app.post("/api/webhooks/stripe", async (req, res) => {
    let event: Stripe.Event;
    try {
      event = await parseStripeEvent(req.rawBody as Buffer | undefined, req.get("stripe-signature"));
    } catch (error) {
      if (error instanceof StripeWebhookError) return res.status(400).json({ error: error.message });
      console.error("Stripe webhook error:", error);
      return res.status(500).json({ error: "Webhook failed" });
    }
    try {
      const seen = await recordStripeEvent(event);
      if (seen === "duplicate") {
        console.log(`[Stripe] ${event.type} ${event.id}: duplicate delivery, already processed`);
        return res.json({ received: true, duplicate: true });
      }
      const result = await applyStripeEvent(event);
      await markStripeEvent(event.id, { outcome: result.outcome ?? (result.handled ? "handled" : "unhandled") });
      if (result.outcome) console.log(`[Stripe] ${event.type}: ${result.outcome}${result.invoiceId ? ` (invoice ${result.invoiceId})` : ""}`);
      res.json({ received: true });
    } catch (error) {
      console.error("Stripe webhook error:", error);
      await markStripeEvent(event.id, { error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
      res.status(500).json({ error: "Webhook failed" });
    }
  });

  // On-demand catch-up with Stripe, the same sweep the scheduler runs nightly.
  app.post("/api/payments/reconcile", requireAdmin, async (_req, res) => {
    if (!stripeEnabled()) return res.status(503).json({ error: "Online payments aren't set up (STRIPE_SECRET_KEY missing)." });
    try {
      res.json(await reconcileWithStripe());
    } catch (error) {
      console.error("Stripe reconcile error:", error);
      res.status(500).json({ error: "Couldn't reconcile with Stripe" });
    }
  });

  app.post("/api/webhooks/resend", async (req, res) => {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret) return res.status(503).json({ error: "Resend webhook secret is not configured" });
    const valid = Buffer.isBuffer(req.rawBody) && verifyResendSignature(req.rawBody, {
      id: req.get("svix-id"), timestamp: req.get("svix-timestamp"), signature: req.get("svix-signature"),
    }, secret);
    if (!valid) return res.status(401).json({ error: "Invalid webhook signature" });
    try {
      await applyResendEvent(req.body);
      res.json({ ok: true });
    } catch (error) {
      console.error("Resend webhook error:", error);
      res.status(500).json({ error: "Failed to process webhook" });
    }
  });

  // All routes below require authentication
  app.use("/api", (req, res, next) => {
    // Signed provider webhooks arrive without a JobsOxo session.
    if (req.path === "/gusto/webhook" || req.path === "/webhooks/resend" || req.path === "/webhooks/stripe") return next();
    return requireAuth(req, res, next);
  });

  // Until first-run setup is finished, only what the welcome screen needs.
  app.use("/api", (req, res, next) => {
    if (req.path === "/gusto/webhook" || req.path === "/webhooks/resend" || req.path === "/webhooks/stripe") return next();
    return requireSetup(req, res, next);
  });

  registerNoteRoutes(app);
  registerScheduleEntryRoutes(app);
  registerEstimateRoutes(app);
  registerSetupRoutes(app, requireAdmin);

  app.get("/api/address-suggestions", async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const sessionToken = typeof req.query.sessionToken === "string" ? req.query.sessionToken : undefined;
    if (query.length < 3 || query.length > 200) {
      return res.status(400).json({ error: "Enter at least 3 address characters" });
    }
    try {
      res.json(await searchAddressesForUser(req.session.userId!, query, sessionToken));
    } catch (error) {
      if (error instanceof AddressLookupRateLimitError) {
        res.set("Retry-After", String(error.retryAfterSeconds));
        return res.status(429).json({
          error: "Too many address suggestion requests. You can keep entering the address manually.",
          retryAfterSeconds: error.retryAfterSeconds,
        });
      }
      console.error("Address suggestion error:", error);
      res.status(502).json({ error: "Address suggestions are temporarily unavailable" });
    }
  });

  app.get("/api/address-details", async (req, res) => {
    const placeId = typeof req.query.placeId === "string" ? req.query.placeId.trim() : "";
    const sessionToken = typeof req.query.sessionToken === "string" ? req.query.sessionToken : undefined;
    if (!placeId || placeId.length > 500) {
      return res.status(400).json({ error: "A valid place ID is required" });
    }
    try {
      res.json(await getAddressDetailsForUser(req.session.userId!, placeId, sessionToken));
    } catch (error) {
      if (error instanceof AddressLookupRateLimitError) {
        res.set("Retry-After", String(error.retryAfterSeconds));
        return res.status(429).json({
          error: "Too many address detail requests. The selected address can still be entered manually.",
          retryAfterSeconds: error.retryAfterSeconds,
        });
      }
      console.error("Address details error:", error);
      res.status(502).json({ error: "Address details are temporarily unavailable" });
    }
  });

  // Dashboard
  app.get("/api/dashboard", async (req, res) => {
    try {
      const now = new Date();

      // Greeting (the time of day is the viewer's, so the browser picks it)
      const user = req.session?.userId ? await storage.getUser(req.session.userId as string) : null;
      const firstName = user?.displayName?.trim() || "there";

      // "Today" is the viewer's calendar day (the browser sends it); the
      // server's own clock is UTC, which runs ahead of US evenings. Every
      // boundary below is a calendar day encoded as UTC midnight, the same
      // way due dates, job dates and time entries are stored.
      const today = parseCalendarDay(req.query.today) ?? businessDay(now);
      const atMidnight = (day: string) => new Date(`${day}T00:00:00.000Z`);
      const todayStart = atMidnight(today);
      const todayEnd = new Date(atMidnight(addCalendarDays(today, 1)).getTime() - 1);
      const [year, month] = today.split("-").map(Number);
      const startOfThisMonth = new Date(Date.UTC(year, month - 1, 1));
      const startOfLastMonth = new Date(Date.UTC(year, month - 2, 1));
      const endOfLastMonth   = new Date(startOfThisMonth.getTime() - 1);
      const dueSoonDate = atMidnight(addCalendarDays(today, 30));

      // All invoices with client + job names
      const allInvoices = await db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          clientId: invoices.clientId,
          jobId: invoices.jobId,
          status: invoices.status,
          total: invoices.total,
          balance: invoices.balance,
          dueDate: invoices.dueDate,
          clientName: clients.name,
          jobTitle: jobs.title,
        })
        .from(invoices)
        .leftJoin(clients, eq(invoices.clientId, clients.id))
        .leftJoin(jobs, eq(invoices.jobId, jobs.id));

      const openStatuses = ["sent", "partial", "overdue"];
      const openInvoices = allInvoices.filter(r => openStatuses.includes(r.status));
      const outstanding = {
        total: openInvoices.reduce((s, r) => s + Number(r.balance), 0),
        invoiceCount: openInvoices.length,
        clientCount: new Set(openInvoices.map(r => r.clientId)).size,
        overdue: openInvoices
          .filter(r => r.status === "overdue")
          .reduce((s, r) => s + Number(r.balance), 0),
        dueSoon: openInvoices
          .filter(r => {
            if (r.status !== "sent" || !r.dueDate) return false;
            const dd = new Date(r.dueDate);
            return dd >= todayStart && dd <= dueSoonDate;
          })
          .reduce((s, r) => s + Number(r.balance), 0),
        draft: allInvoices
          .filter(r => r.status === "draft")
          .reduce((s, r) => s + Number(r.total), 0),
      };

      // Payments — this month vs last month
      const [thisMonthPmt, lastMonthPmt] = await Promise.all([
        db.select({ total: sql<number>`COALESCE(SUM(${payments.amount}::numeric), 0)` })
          .from(payments)
          .where(sql`${payments.paymentDate} >= ${startOfThisMonth}`),
        db.select({ total: sql<number>`COALESCE(SUM(${payments.amount}::numeric), 0)` })
          .from(payments)
          .where(sql`${payments.paymentDate} >= ${startOfLastMonth} AND ${payments.paymentDate} <= ${endOfLastMonth}`),
      ]);
      const thisAmt = Number(thisMonthPmt[0]?.total) || 0;
      const lastAmt = Number(lastMonthPmt[0]?.total) || 0;
      const momDeltaPct = lastAmt > 0 ? Math.round(((thisAmt - lastAmt) / lastAmt) * 100) : (thisAmt > 0 ? 100 : 0);

      // Active jobs + crew / hours today
      const [activeJobsRows, hoursTodayRows, crewsTodayRows] = await Promise.all([
        db.select({ count: sql<number>`count(*)` }).from(jobs).where(sql`${jobs.status} = 'in_progress'`),
        db.select({ total: sql<number>`COALESCE(SUM(${timeEntries.hoursWorked}::numeric), 0)` })
          .from(timeEntries).where(sql`${timeEntries.date} >= ${todayStart} AND ${timeEntries.date} <= ${todayEnd}`),
        db.select({ count: sql<number>`COUNT(DISTINCT ${timeEntries.employeeId})` })
          .from(timeEntries).where(sql`${timeEntries.date} >= ${todayStart} AND ${timeEntries.date} <= ${todayEnd}`),
      ]);

      // Needs attention — overdue OR due today, sorted most overdue first
      const needsAttention = allInvoices
        .filter(r => {
          if (r.status === "overdue") return true;
          if ((r.status === "sent" || r.status === "partial") && r.dueDate) {
            const dd = new Date(r.dueDate);
            return dd >= todayStart && dd <= todayEnd;
          }
          return false;
        })
        .map(r => {
          const dueDate = r.dueDate ? new Date(r.dueDate) : null;
          let reason: "overdue" | "due-today" | "deposit-due" | "payment-mismatch" | "unmatched-deposit" = "due-today";
          let detail = "Due today";
          let daysOverdue = 0;
          if (r.status === "overdue") {
            reason = "overdue";
            daysOverdue = dueDate
              ? Math.floor((todayStart.getTime() - dueDate.getTime()) / 86_400_000)
              : 0;
            detail = `${daysOverdue} day${daysOverdue !== 1 ? "s" : ""} overdue`;
          } else if (r.status === "partial") {
            detail = "Balance due today · partially paid";
          }
          return { invoiceId: r.id, invoiceNumber: r.invoiceNumber, client: r.clientName || "Unknown", project: r.jobTitle ?? undefined, reason, detail, balance: Number(r.balance), daysOverdue };
        })
        .sort((a, b) => b.daysOverdue - a.daysOverdue);

      // Payment mismatches found by the Stripe reconcile go first: money moved
      // and the books disagree, which beats any reminder.
      const byId = new Map(allInvoices.map((r) => [r.id, r]));
      const mismatches = (await openPaymentDiscrepancies()).flatMap((d) => {
        const r = byId.get(d.invoiceId);
        if (!r) return [];
        return [{ invoiceId: r.id, invoiceNumber: r.invoiceNumber, client: r.clientName || "Unknown", project: r.jobTitle ?? undefined, reason: "payment-mismatch" as const, detail: d.detail, balance: Number(r.balance), daysOverdue: 0 }];
      });
      // Hand-recorded payments the bank feed hasn't confirmed, once a bank is connected.
      const unmatched = (await unmatchedManualPayments(new Date(`${today}T23:59:59Z`))).flatMap((u) => {
        const r = byId.get(u.invoiceId);
        if (!r) return [];
        return [{ invoiceId: r.id, invoiceNumber: r.invoiceNumber, client: r.clientName || "Unknown", project: r.jobTitle ?? undefined, reason: "unmatched-deposit" as const, detail: describeUnmatched(u), balance: Number(r.balance), daysOverdue: 0 }];
      });
      const flagged = [...mismatches, ...unmatched.filter((u) => !mismatches.some((m) => m.invoiceId === u.invoiceId))];
      const attention = [...flagged, ...needsAttention.filter((item) => !flagged.some((f) => f.invoiceId === item.invoiceId))];

      // This week Mon–Fri, as calendar days
      const weekDays = workweekOf(today);
      const monday = atMidnight(weekDays[0]);
      const friday = new Date(atMidnight(addCalendarDays(weekDays[4], 1)).getTime() - 1);

      const weekJobs = await db
        .select({ id: jobs.id, title: jobs.title, startDate: jobs.startDate, endDate: jobs.endDate })
        .from(jobs)
        .where(sql`${jobs.startDate} IS NOT NULL AND ${jobs.startDate} <= ${friday} AND (${jobs.endDate} IS NULL OR ${jobs.endDate} >= ${monday})`);

      const JOB_COLORS = ["#3b82f6","#10b981","#8b5cf6","#f59e0b","#ef4444","#06b6d4","#f97316"];
      const colorMap = new Map<string, string>();
      let ci = 0;
      const getColor = (id: string) => { if (!colorMap.has(id)) colorMap.set(id, JOB_COLORS[ci++ % JOB_COLORS.length]); return colorMap.get(id)!; };
      const WDAYS = ["MON","TUE","WED","THU","FRI"];
      const entriesByDay = await scheduleEntriesByDay(weekDays);

      const week = weekDays.map((date, i) => {
        return {
          date,
          weekday: WDAYS[i],
          dayNum: Number(date.slice(8, 10)),
          isToday: date === today,
          // Site visits, estimates, pickups: on the calendar without being jobs.
          entries: entriesByDay.get(date) ?? [],
          jobs: weekJobs
            .filter(j => {
              if (!j.startDate) return false;
              const start = calendarDay(j.startDate);
              // No end date means the job is still running: it shows through today.
              const end = j.endDate ? calendarDay(j.endDate) : (start > today ? start : today);
              return start <= date && end >= date;
            })
            .map(j => ({ jobId: j.id, label: j.title, crewSize: 0, color: getColor(j.id) })),
        };
      });

      res.json({
        outstanding,
        collectedThisMonth: { amount: thisAmt, momDeltaPct },
        activeJobs: { count: Number(activeJobsRows[0]?.count) || 0, crews: Number(crewsTodayRows[0]?.count) || 0, hoursToday: Math.round(Number(hoursTodayRows[0]?.total) || 0) },
        needsAttention: attention,
        week,
        greeting: { firstName },
      });
    } catch (error) {
      console.error("Dashboard error:", error);
      res.status(500).json({ error: "Failed to load dashboard" });
    }
  });

  // Clients
  app.get("/api/clients", async (req, res) => {
    try {
      const allClients = await storage.getClients();
      const clientsWithStats = await Promise.all(
        allClients.map(async (client) => {
          const stats = await storage.getClientStats(client.id);
          return { ...client, ...stats };
        })
      );
      res.json(clientsWithStats);
    } catch (error) {
      console.error("Get clients error:", error);
      res.status(500).json({ error: "Failed to get clients" });
    }
  });

  app.get("/api/clients/:id", async (req, res) => {
    try {
      const client = await storage.getClient(req.params.id);
      if (!client) {
        return res.status(404).json({ error: "Client not found" });
      }
      res.json(client);
    } catch (error) {
      console.error("Get client error:", error);
      res.status(500).json({ error: "Failed to get client" });
    }
  });

  app.post("/api/clients", async (req, res) => {
    try {
      const parsed = insertClientSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const client = await storage.createClient(parsed.data);
      res.status(201).json(client);
    } catch (error) {
      console.error("Create client error:", error);
      res.status(500).json({ error: "Failed to create client" });
    }
  });

  app.patch("/api/clients/:id", async (req, res) => {
    try {
      const parsed = insertClientSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const client = await storage.updateClient(req.params.id, parsed.data);
      if (!client) {
        return res.status(404).json({ error: "Client not found" });
      }
      res.json(client);
    } catch (error) {
      console.error("Update client error:", error);
      res.status(500).json({ error: "Failed to update client" });
    }
  });

  app.delete("/api/clients/:id", async (req, res) => {
    try {
      await storage.deleteClient(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Delete client error:", error);
      res.status(500).json({ error: "Failed to delete client" });
    }
  });

  // Jobs
  app.get("/api/jobs", async (req, res) => {
    try {
      const allJobs = await storage.getJobs();
      const assignments = await db.select({
        jobId: employeeAssignments.jobId,
        id: employees.id,
        name: employees.name,
      }).from(employeeAssignments).innerJoin(employees, eq(employeeAssignments.employeeId, employees.id));
      const crews = new Map<string, { id: string; name: string }[]>();
      for (const { jobId, id, name } of assignments) {
        const crew = crews.get(jobId) ?? [];
        crew.push({ id, name });
        crews.set(jobId, crew);
      }
      const jobsWithClients = await Promise.all(
        allJobs.map(async (job) => {
          const client = await storage.getClient(job.clientId);
          return { ...job, client, assignedEmployees: crews.get(job.id) ?? [] };
        })
      );
      res.json(jobsWithClients);
    } catch (error) {
      console.error("Get jobs error:", error);
      res.status(500).json({ error: "Failed to get jobs" });
    }
  });

  app.get("/api/jobs/:id", async (req, res) => {
    try {
      const job = await storage.getJob(req.params.id);
      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }
      const client = await storage.getClient(job.clientId);

      // Invoices linked to this job, with their line items
      const jobInvoices = await storage.getInvoices();
      const linkedInvoices = jobInvoices.filter((inv) => inv.jobId === job.id);
      const invoicesWithItems = await Promise.all(
        linkedInvoices.map(async (inv) => {
          const items = await db
            .select()
            .from(lineItems)
            .where(eq(lineItems.invoiceId, inv.id));
          return { ...inv, lineItems: items };
        })
      );

      // Employee assignments with employee details
      const assignments = await storage.getAssignmentsByJob(job.id);
      const assignedEmployees = await Promise.all(
        assignments.map((a) => storage.getEmployee(a.employeeId))
      );

      // Outstanding balance across all invoices for this job
      const outstandingBalance = linkedInvoices.reduce(
        (sum, inv) => sum + Number(inv.balance ?? 0),
        0
      );
      const totalMaterialCost = await storage.getJobMaterialTotal(job.id);

      res.json({
        ...job,
        client,
        invoices: invoicesWithItems,
        employees: assignedEmployees.filter(Boolean),
        outstandingBalance: String(outstandingBalance),
        totalMaterialCost,
      });
    } catch (error) {
      console.error("Get job error:", error);
      res.status(500).json({ error: "Failed to get job" });
    }
  });

  app.post("/api/jobs", async (req, res) => {
    try {
      const parsed = insertJobSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      // Two jobs a person can't tell apart, or a second job at the same site
      // that may really be the first one, are the start of billing mix-ups.
      const lookalikes = await lookalikeJobs(parsed.data);
      if (lookalikes.sameTitle.length > 0) {
        return res.status(409).json({
          code: "duplicate_job_title", jobs: lookalikes.sameTitle,
          error: `This client already has a job called "${lookalikes.sameTitle[0].title}". Give this one a name that tells them apart, such as the phase or area.`,
          details: { title: ["This client already has a job with this name"] },
        });
      }
      if (lookalikes.sameSite.length > 0 && req.body?.confirmSeparateWork !== true) {
        return res.status(409).json({
          code: "same_site_job", jobs: lookalikes.sameSite,
          error: `There's already a job at this address: ${lookalikes.sameSite.map((job) => `"${job.title}"`).join(", ")}. Is this a separate body of work, like another phase?`,
        });
      }
      const job = await storage.createJob(parsed.data);
      res.status(201).json(job);
    } catch (error) {
      console.error("Create job error:", error);
      res.status(500).json({ error: "Failed to create job" });
    }
  });

  app.patch("/api/jobs/:id", async (req, res) => {
    try {
      const parsed = insertJobSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      if (parsed.data.title !== undefined || parsed.data.clientId !== undefined) {
        const current = await storage.getJob(req.params.id);
        if (current) {
          const { sameTitle } = await lookalikeJobs({ clientId: parsed.data.clientId ?? current.clientId, title: parsed.data.title ?? current.title }, current.id);
          if (sameTitle.length > 0) {
            return res.status(409).json({
              code: "duplicate_job_title", jobs: sameTitle,
              error: `This client already has a job called "${sameTitle[0].title}". Give this one a name that tells them apart, such as the phase or area.`,
              details: { title: ["This client already has a job with this name"] },
            });
          }
        }
      }
      const job = await storage.updateJob(req.params.id, parsed.data);
      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }
      res.json(job);
    } catch (error) {
      console.error("Update job error:", error);
      res.status(500).json({ error: "Failed to update job" });
    }
  });

  app.delete("/api/jobs/:id", async (req, res) => {
    try {
      await storage.deleteJob(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Delete job error:", error);
      res.status(500).json({ error: "Failed to delete job" });
    }
  });

  // What the pricing page and invoice builder warn about up front: why the
  // job's pricing counts as agreed, and the invoices it already has.
  app.get("/api/jobs/:id/safeguards", async (req, res) => {
    try {
      if (!(await storage.getJob(req.params.id))) return res.status(404).json({ error: "Job not found" });
      const [pricingAgreed, invoicesForJob] = await Promise.all([pricingAgreedReasons(req.params.id), jobInvoices(req.params.id)]);
      res.json({ pricingAgreed, invoices: invoicesForJob });
    } catch (error) {
      console.error("Job safeguards error:", error);
      res.status(500).json({ error: "Failed to check the job" });
    }
  });

  // Staged billing: the job's contract, what's been invoiced and paid, and what's left.
  app.get("/api/jobs/:id/billing", async (req, res) => {
    try {
      if (!(await storage.getJob(req.params.id))) return res.status(404).json({ error: "Job not found" });
      res.json(await jobBilling(req.params.id));
    } catch (error) {
      console.error("Job billing error:", error);
      res.status(500).json({ error: "Failed to load job billing" });
    }
  });

  // Job Materials
  app.get("/api/materials", async (req, res) => {
    try {
      const jobId = typeof req.query.jobId === "string" ? req.query.jobId : undefined;
      const materials = await storage.getJobMaterials(jobId);
      const jobsById = new Map((await storage.getJobs()).map((job) => [job.id, job]));
      res.json(materials.map((material) => ({
        ...material,
        job: material.jobId ? jobsById.get(material.jobId) ?? null : null,
      })));
    } catch (error) {
      console.error("Get materials error:", error);
      res.status(500).json({ error: "Failed to get materials" });
    }
  });

  app.post("/api/materials", async (req, res) => {
    try {
      const parsed = insertJobMaterialSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      if (parsed.data.jobId && !(await storage.getJob(parsed.data.jobId))) {
        return res.status(400).json({ error: "Job not found" });
      }
      const material = await storage.createJobMaterial(parsed.data);
      res.status(201).json(material);
    } catch (error) {
      console.error("Create material error:", error);
      res.status(500).json({ error: "Failed to create material" });
    }
  });

  app.patch("/api/materials/:id", async (req, res) => {
    try {
      const existing = await storage.getJobMaterial(req.params.id);
      if (!existing) return res.status(404).json({ error: "Material not found" });
      const parsed = insertJobMaterialSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      if (parsed.data.jobId && !(await storage.getJob(parsed.data.jobId))) {
        return res.status(400).json({ error: "Job not found" });
      }
      const material = await storage.updateJobMaterial(req.params.id, parsed.data);
      if (!material) return res.status(404).json({ error: "Material not found" });
      res.json(material);
    } catch (error) {
      console.error("Update material error:", error);
      res.status(500).json({ error: "Failed to update material" });
    }
  });

  app.delete("/api/materials/:id", async (req, res) => {
    try {
      const existing = await storage.getJobMaterial(req.params.id);
      if (!existing) return res.status(404).json({ error: "Material not found" });
      await storage.deleteJobMaterial(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Delete material error:", error);
      res.status(500).json({ error: "Failed to delete material" });
    }
  });

  // Job Documents
  const multerDocLib = _require("multer") as typeof import("multer");
  const docUpload = multerDocLib({ storage: multerDocLib.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

  // Receipt scanning: Claude reads a photo or PDF of a receipt into proposed
  // material lines; the browser shows them for review and saves the kept ones
  // through /api/materials/bulk. Nothing is written during the scan.
  app.get("/api/materials/scan-receipt/status", requireAuth, (_req, res) => {
    const available = invoiceAssistantConfigured();
    res.json({ available, missing: available ? [] : claudeCredentialsMissing() });
  });

  const receiptUpload = multerDocLib({ storage: multerDocLib.memoryStorage(), limits: { fileSize: RECEIPT_MAX_BYTES, files: 1 } });
  app.post("/api/materials/scan-receipt", requireAuth, (req, res) => {
    if (!invoiceAssistantConfigured()) {
      return res.status(503).json({ error: "Receipt scanning isn't set up on this server yet." });
    }
    receiptUpload.single("receipt")(req, res, async (err: unknown) => {
      if (err) {
        if ((err as { code?: string }).code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({ error: "That file is too large. Receipts must be under 10 MB." });
        }
        console.error("Receipt upload error:", err);
        return res.status(400).json({ error: "The receipt couldn't be uploaded." });
      }
      if (!req.file) return res.status(400).json({ error: "Choose a photo or PDF of the receipt." });
      if (!isReceiptMediaType(req.file.mimetype)) {
        return res.status(415).json({ error: "Use a JPEG, PNG, WebP or GIF photo, or a PDF." });
      }
      try {
        const settings = await storage.getSettings();
        const scan = await scanReceipt({ data: req.file.buffer, mediaType: req.file.mimetype }, settings);
        res.json(scan);
      } catch (error) {
        console.error("Receipt scan error:", error);
        res.status(502).json({ error: receiptScanErrorMessage(error) });
      }
    });
  });

  app.post("/api/materials/bulk", async (req, res) => {
    const parsed = z.object({ materials: z.array(insertJobMaterialSchema).min(1, "Pick at least one item to save").max(200) }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      const jobIds = [...new Set(parsed.data.materials.map((material) => material.jobId).filter((id): id is string => !!id))];
      for (const jobId of jobIds) {
        if (!(await storage.getJob(jobId))) return res.status(400).json({ error: "Job not found" });
      }
      const created = await storage.createJobMaterials(parsed.data.materials);
      res.status(201).json(created);
    } catch (error) {
      console.error("Create materials error:", error);
      res.status(500).json({ error: "Failed to save the materials" });
    }
  });

  app.get("/api/jobs/:id/documents", async (req, res) => {
    try {
      const docs = await storage.getJobDocuments(req.params.id);
      res.json(docs.map(({ fileData: _fd, ...rest }) => rest));
    } catch (error) {
      console.error("Get job documents error:", error);
      res.status(500).json({ error: "Failed to get documents" });
    }
  });

  app.post("/api/jobs/:id/documents", (req, res) => {
    docUpload.single("file")(req, res, async (err: unknown) => {
      if (err) {
        const uploadError = err as Error & { code?: string };
        if (uploadError.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({ error: "File too large. Maximum size is 10 MB." });
        }
        console.error("Upload middleware error:", uploadError);
        return res.status(500).json({ error: "Failed to upload document" });
      }
      try {
        const job = await storage.getJob(req.params.id);
        if (!job) return res.status(404).json({ error: "Job not found" });
        if (!req.file) return res.status(400).json({ error: "No file uploaded" });
        const fileData = req.file.buffer.toString("base64");
        const doc = await storage.createJobDocument({
          jobId: req.params.id,
          fileName: req.file.originalname,
          fileType: req.file.mimetype,
          fileSize: req.file.size,
          fileData,
        });
        const { fileData: _fd, ...rest } = doc;
        res.status(201).json(rest);
      } catch (error) {
        console.error("Upload document error:", error);
        res.status(500).json({ error: "Failed to upload document" });
      }
    });
  });

  app.get("/api/job-documents/:docId/download", async (req, res) => {
    try {
      const doc = await storage.getJobDocument(req.params.docId);
      if (!doc) return res.status(404).json({ error: "Document not found" });
      const buffer = Buffer.from(doc.fileData, "base64");
      res.setHeader("Content-Type", doc.fileType);
      res.setHeader("Content-Disposition", `attachment; filename="${doc.fileName}"`);
      res.setHeader("Content-Length", buffer.length);
      res.send(buffer);
    } catch (error) {
      console.error("Download document error:", error);
      res.status(500).json({ error: "Failed to download document" });
    }
  });

  app.delete("/api/job-documents/:docId", async (req, res) => {
    try {
      const doc = await storage.getJobDocument(req.params.docId);
      if (!doc) return res.status(404).json({ error: "Document not found" });
      await storage.deleteJobDocument(req.params.docId);
      res.status(204).send();
    } catch (error) {
      console.error("Delete document error:", error);
      res.status(500).json({ error: "Failed to delete document" });
    }
  });

  // Line Items
  app.get("/api/jobs/:id/line-items", async (req, res) => {
    try {
      const items = await storage.getLineItems(req.params.id);
      res.json(items);
    } catch (error) {
      console.error("Get line items error:", error);
      res.status(500).json({ error: "Failed to get line items" });
    }
  });

  // A job's own lines are its pricing; once that's agreed (accepted estimate,
  // work under way, or invoiced) a change needs a deliberate yes. Change-order
  // lines are the normal way to add work to an agreed job, so they pass.
  async function refuseAgreedPricingChange(res: Response, jobIds: Array<string | null | undefined>, confirmed: unknown) {
    if (confirmed === true || confirmed === "1" || confirmed === "true") return false;
    for (const jobId of new Set(jobIds.filter((value): value is string => !!value))) {
      const reasons = await pricingAgreedReasons(jobId);
      if (reasons.length === 0) continue;
      const job = await storage.getJob(jobId);
      res.status(409).json({ code: "pricing_agreed", reasons, job: job ? { id: job.id, title: job.title, address: job.address, clientId: job.clientId } : null, error: pricingAgreedMessage(job ?? { title: "this job" }, reasons) });
      return true;
    }
    return false;
  }
  const PRICING_FIELDS = ["jobId", "description", "quantity", "unit", "rate", "amount", "amountHigh", "kind", "category", "isChangeOrder"] as const;

  app.post("/api/line-items", async (req, res) => {
    try {
      const parsed = insertLineItemSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      if (!parsed.data.invoiceId && !parsed.data.isChangeOrder && await refuseAgreedPricingChange(res, [parsed.data.jobId], req.body?.confirmAgreedChange)) return;
      const item = await storage.createLineItem(parsed.data);
      res.status(201).json(item);
    } catch (error) {
      console.error("Create line item error:", error);
      res.status(500).json({ error: "Failed to create line item" });
    }
  });

  app.patch("/api/line-items/:id", async (req, res) => {
    try {
      const existing = await storage.getLineItem(req.params.id);
      if (!existing) return res.status(404).json({ error: "Line item not found" });
      const parsed = updateLineItemSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      // Moving a line between jobs changes both jobs' pricing.
      const changesPricing = PRICING_FIELDS.some((field) => field in parsed.data && String(parsed.data[field] ?? "") !== String(existing[field] ?? ""));
      const staysChangeOrder = !!existing.isChangeOrder && parsed.data.isChangeOrder !== false;
      if (!existing.invoiceId && changesPricing && !staysChangeOrder
        && await refuseAgreedPricingChange(res, [existing.jobId, parsed.data.jobId], req.body?.confirmAgreedChange)) return;
      const item = await storage.updateLineItem(req.params.id, parsed.data);
      if (!item) return res.status(404).json({ error: "Line item not found" });
      if (existing.invoiceId) await recalcInvoiceTotals(existing.invoiceId);
      res.json(item);
    } catch (error) {
      console.error("Update line item error:", error);
      res.status(500).json({ error: "Failed to update line item" });
    }
  });

  app.delete("/api/line-items/:id", async (req, res) => {
    try {
      const existing = await storage.getLineItem(req.params.id);
      if (!existing) return res.status(404).json({ error: "Line item not found" });
      if (!existing.invoiceId && !existing.isChangeOrder && await refuseAgreedPricingChange(res, [existing.jobId], req.query.confirmAgreedChange)) return;
      await storage.deleteLineItem(req.params.id);
      if (existing.invoiceId) await recalcInvoiceTotals(existing.invoiceId);
      res.status(204).send();
    } catch (error) {
      console.error("Delete line item error:", error);
      res.status(500).json({ error: "Failed to delete line item" });
    }
  });

  // Put a job's lines in the order given (every job line, each once).
  app.put("/api/jobs/:id/line-items/order", async (req, res) => {
    try {
      const parsed = z.object({ ids: z.array(z.string()).min(1) }).safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { ids } = parsed.data;
      const current = await storage.getLineItems(req.params.id);
      const known = new Set(current.map((item) => item.id));
      if (ids.length !== current.length || new Set(ids).size !== ids.length || !ids.every((id) => known.has(id))) {
        return res.status(409).json({ error: "The list changed while you were reordering. Reload and try again." });
      }
      await db.transaction(async (tx) => {
        for (const [index, id] of ids.entries()) {
          await tx.update(lineItems).set({ sortOrder: index + 1 }).where(eq(lineItems.id, id));
        }
      });
      res.json(await storage.getLineItems(req.params.id));
    } catch (error) {
      console.error("Reorder line items error:", error);
      res.status(500).json({ error: "Failed to reorder line items" });
    }
  });

  // Add a line item (incl. change orders) to an existing invoice and recalc totals
  app.post("/api/invoices/:id/line-items", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      const bodySchema = z.object({
        category: z.string().min(1),
        description: z.string().min(1),
        quantity: z.coerce.number().positive(),
        unit: z.string().min(1),
        rate: z.coerce.number().positive(),
        isChangeOrder: z.boolean().optional().default(false),
        changeOrderReason: z.string().optional().nullable(),
        section: z.string().optional().nullable(),
        refs: z.string().optional().nullable(),
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);

      const { quantity, rate, ...rest } = parsed.data;
      const amount = quantity * rate;

      const newItem = await storage.createLineItem({
        invoiceId: invoice.id,
        jobId: invoice.jobId ?? null,
        category: rest.category,
        description: rest.description,
        quantity: String(quantity),
        unit: rest.unit,
        rate: String(rate),
        amount: String(amount),
        isChangeOrder: rest.isChangeOrder,
        changeOrderReason: rest.changeOrderReason ?? null,
        section: rest.section ?? null,
        refs: rest.refs ?? null,
      });

      // Recalculate invoice totals from all its line items
      const allItems = await db
        .select()
        .from(lineItems)
        .where(eq(lineItems.invoiceId, invoice.id));
      const newSubtotal = allItems.reduce((s, i) => s + Number(i.amount), 0);
      const newTax = newSubtotal * (Number(invoice.taxRate) / 100);
      const newTotal = newSubtotal + newTax;
      const alreadyPaid = Number(invoice.amountPaid);
      const newBalance = newTotal - alreadyPaid;

      await storage.updateInvoice(invoice.id, {
        subtotal: String(newSubtotal),
        taxAmount: String(newTax),
        total: String(newTotal),
        balance: String(newBalance),
        status: statusForBalance(invoice.status, newBalance, alreadyPaid),
      });

      res.status(201).json(newItem);
    } catch (error) {
      console.error("Add invoice line item error:", error);
      res.status(500).json({ error: "Failed to add line item" });
    }
  });

  // Invoices
  app.get("/api/invoices", async (req, res) => {
    try {
      const allInvoices = await storage.getInvoices();
      // Work status per invoice, in one query rather than one per row.
      const statuses = allInvoices.length
        ? await db.select({ invoiceId: lineItems.invoiceId, status: lineItems.status }).from(lineItems)
          .where(inArray(lineItems.invoiceId, allInvoices.map((invoice) => invoice.id)))
        : [];
      const deliveries = await latestDeliveries(allInvoices.map((invoice) => invoice.id));
      const invoicesWithRelations = await Promise.all(
        allInvoices.map(async (invoice) => {
          const client = await storage.getClient(invoice.clientId);
          const job = invoice.jobId ? await storage.getJob(invoice.jobId) : null;
          const workProgress = lineItemProgress(statuses.filter((row) => row.invoiceId === invoice.id));
          const latest = deliveries.get(invoice.id);
          const lastEmail = latest ? { kind: latest.kind, status: latest.status, detail: latest.detail, createdAt: latest.createdAt } : null;
          return { ...invoice, client, job, workProgress, lastEmail };
        })
      );
      res.json(invoicesWithRelations);
    } catch (error) {
      console.error("Get invoices error:", error);
      res.status(500).json({ error: "Failed to get invoices" });
    }
  });

  app.get("/api/change-orders", async (req, res) => {
    try {
      const orders = await storage.getAllChangeOrders();
      res.json(orders);
    } catch (error) {
      console.error("Get change orders error:", error);
      res.status(500).json({ error: "Failed to get change orders" });
    }
  });

  app.post("/api/change-orders", async (req, res) => {
    try {
      const parsed = insertChangeOrderSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const invoice = await storage.getInvoice(parsed.data.invoiceId);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      const order = await storage.createChangeOrder(parsed.data);
      res.status(201).json(order);
    } catch (error) {
      res.status(500).json({ error: "Failed to create change order" });
    }
  });

  // Every client email about this invoice and whether it arrived. Checks
  // Resend for unfinished ones, so this works even without the webhook.
  app.get("/api/invoices/:id/deliveries", async (req, res) => {
    try {
      await refreshDeliveries(req.params.id, process.env.RESEND_API_KEY);
      res.json(await listDeliveries(req.params.id));
    } catch (error) {
      console.error("Get email deliveries error:", error);
      res.status(500).json({ error: "Failed to get email deliveries" });
    }
  });

  app.get("/api/invoices/:id", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }
      const client = await storage.getClient(invoice.clientId);
      const job = invoice.jobId ? await storage.getJob(invoice.jobId) : null;
      const invoiceLineItems = await db
        .select()
        .from(lineItems)
        .where(eq(lineItems.invoiceId, invoice.id));
      // Fetch payments joined with plaid_transactions to flag bank-confirmed ones
      const rawPayments = await storage.getPaymentsByInvoice(invoice.id);
      const invoicePayments = await Promise.all(
        rawPayments.map(async (payment) => {
          const [plaidTx] = await db
            .select({
              plaidTransactionId: plaidTransactions.plaidTransactionId,
              date: plaidTransactions.date,
              name: plaidTransactions.name,
              merchantName: plaidTransactions.merchantName,
              amount: plaidTransactions.amount,
            })
            .from(plaidTransactions)
            .where(eq(plaidTransactions.matchedPaymentId, payment.id))
            .limit(1);
          return plaidTx ? { ...payment, plaidTransaction: plaidTx } : payment;
        })
      );
      const invoiceChangeOrders = await storage.getChangeOrdersByInvoice(invoice.id);
      
      const baseUrl = getAppBaseUrl();
      const payUrl = invoice.status === "draft" ? null : `${baseUrl || ""}/pay/${await ensurePayToken(invoice.id)}`;
      res.json({
        ...invoice,
        client,
        job,
        lineItems: invoiceLineItems,
        payments: invoicePayments,
        changeOrders: invoiceChangeOrders,
        payUrl,
        processingAmount: (await processingAmount(invoice.id)).toFixed(2),
      });
    } catch (error) {
      console.error("Get invoice error:", error);
      res.status(500).json({ error: "Failed to get invoice" });
    }
  });

  // Staged invoices (deposit / progress / final) bill part of a job's contract.
  // The snapshot comes from the job as it stands now and is stored on the invoice.
  async function resolveStage(stage: InvoiceStage, basis: StageBasis | null, jobId: string | null, excludeInvoiceId?: string): Promise<{ snapshot: StageSnapshot | null } | { error: string }> {
    if (!isStaged(stage)) return { snapshot: null };
    if (!jobId) return { error: "Choose the job this invoice bills a stage of." };
    try {
      return { snapshot: await stageSnapshot(jobId, stage, basis, excludeInvoiceId) };
    } catch (error) {
      if (error instanceof StageError) return { error: error.message };
      throw error;
    }
  }
  const stageColumns = (stage: InvoiceStage, basis: StageBasis | null, snapshot: StageSnapshot | null) => snapshot
    ? { stage, stageBasis: stage === "final" ? null : basis, stageNumber: snapshot.stageNumber, contractScope: snapshot.contractScope, contractTotal: snapshot.contractTotal, previouslyInvoiced: snapshot.previouslyInvoiced, previouslyPaid: snapshot.previouslyPaid }
    : { stage: "standalone" as const, stageBasis: null, stageNumber: null, contractScope: null, contractTotal: null, previouslyInvoiced: null, previouslyPaid: null };

  const createInvoiceInputSchema = insertInvoiceSchema
    .pick({ clientId: true, jobId: true, taxRate: true, dueDate: true, notes: true, termsAndConditions: true, recipientEmails: true })
    .extend({
      stage: z.enum(INVOICE_STAGES).optional(),
      stageBasis: stageBasisSchema.nullable().optional(),
      lineItems: z.array(z.object({
        category: z.string(),
        description: z.string(),
        quantity: z.union([z.string(), z.number()]),
        unit: z.string(),
        rate: z.union([z.string(), z.number()]),
        amount: z.union([z.string(), z.number()]).optional(),
        isChangeOrder: z.boolean().optional(),
        changeOrderReason: z.string().optional().nullable(),
        section: z.string().optional().nullable(),
        refs: z.string().optional().nullable(),
        status: z.enum(LINE_ITEM_STATUSES).optional(),
      }).superRefine((item, ctx) => {
        if (item.amount !== undefined) {
          const qty = parseFloat(String(item.quantity));
          const rate = parseFloat(String(item.rate));
          const amount = parseFloat(String(item.amount));
          if (!isNaN(qty) && !isNaN(rate) && !isNaN(amount)) {
            const expected = qty * rate;
            if (Math.abs(amount - expected) > 0.001) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Amount must equal quantity × rate (expected ${expected.toFixed(2)}, got ${amount.toFixed(2)})`,
                path: ["amount"],
              });
            }
          }
        }
      })).optional(),
      send: z.boolean().optional(),
    });

  // Lazy-load multer to avoid Vite SSR hoisting issues in tests
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const multerLib = _require("multer") as typeof import("multer");
  const upload = multerLib({
    storage: multerLib.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ok = /^(application\/pdf|image\/(jpeg|png|webp|gif))$/.test(file.mimetype);
      cb(null, ok);
    },
  });

  app.post("/api/invoices/parse-document", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded. Accepted types: PDF, JPEG, PNG, WebP." });
      }

      let text = "";

      if (req.file.mimetype === "application/pdf") {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any
        // pdf-parse v2 API: new PDFParse({ data: buffer }) then .getText()
        const { PDFParse } = _require("pdf-parse") as { PDFParse: new (opts: { data: Buffer }) => { getText: () => Promise<{ text: string }> } };
        const parser = new PDFParse({ data: req.file.buffer });
        const parsed = await parser.getText();
        text = parsed.text;
      } else {
        return res.status(400).json({ error: "Image OCR not yet supported. Please upload a PDF." });
      }

      if (!text.trim()) {
        return res.json({ lineItems: [], confidence: "low", message: "No readable text found in document." });
      }

      const result = parseDocumentText(text);
      res.json(result);
    } catch (error) {
      console.error("Document parse error:", error);
      res.status(500).json({ error: "Failed to parse document" });
    }
  });

  app.post("/api/invoices/parse-google-doc", requireAuth, async (req, res) => {
    const parsedInput = z.object({
      documentId: z.string().trim().min(1).max(250),
    }).safeParse(req.body);
    if (!parsedInput.success) return badRequest(res, parsedInput.error);

    try {
      const document = await getGoogleDocForInvoice(
        req.session.userId!,
        parsedInput.data.documentId
      );
      const result = parseGoogleDocText(document.text);
      res.json({
        ...result,
        sourceTitle: document.title,
        ...(result.lineItems.length === 0
          ? { message: "No recognizable invoice line items were found in this Google Doc." }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to import Google Doc";
      const status = /not connected|expired|reconnect/i.test(message) ? 401
        : /unavailable|could not read/i.test(message) ? 403
        : /empty|no readable/i.test(message) ? 422
        : 500;
      if (status === 500) console.error("Google Doc parse error:", error);
      res.status(status).json({ error: message });
    }
  });

  app.post("/api/invoices", async (req, res) => {
    try {
      const inputParsed = createInvoiceInputSchema.safeParse(req.body);
      if (!inputParsed.success) return badRequest(res, inputParsed.error);
      const { lineItems: rawItems, send, stage = "standalone", stageBasis = null, ...invoiceData } = inputParsed.data;
      // A second whole-job invoice bills the same work twice (staged invoices
      // are already capped at what's left of the contract).
      if (stage === "standalone" && invoiceData.jobId && req.body?.confirmAlreadyInvoiced !== true) {
        const existing = await jobInvoices(invoiceData.jobId);
        if (existing.length > 0) return res.status(409).json({ code: "job_already_invoiced", invoices: existing, error: alreadyInvoicedMessage(existing) });
      }
      const staged = await resolveStage(stage, stageBasis, invoiceData.jobId ?? null);
      if ("error" in staged) return res.status(400).json({ error: staged.error });
      // A staged invoice carries exactly one billable line, computed from the job's contract.
      const items = staged.snapshot ? [staged.snapshot.lineItem] : rawItems;

      let subtotal = 0;
      if (items && items.length > 0) {
        for (const item of items) {
          const quantity = parseNumeric(item.quantity);
          const rate = parseNumeric(item.rate);
          subtotal += quantity * rate;
        }
      }
      
      const taxRate = parseNumeric(invoiceData.taxRate);
      const taxAmount = subtotal * (taxRate / 100);
      const total = subtotal + taxAmount;
      
      const invoiceNumber = await storage.getNextInvoiceNumber();
      
      const invoice = await storage.createInvoice({
        clientId: invoiceData.clientId,
        jobId: invoiceData.jobId || null,
        invoiceNumber,
        status: "draft",
        subtotal: String(subtotal),
        taxRate: String(taxRate),
        taxAmount: String(taxAmount),
        total: String(total),
        balance: String(total),
        issueDate: new Date(),
        dueDate: invoiceData.dueDate,
        notes: invoiceData.notes || null,
        termsAndConditions: invoiceData.termsAndConditions || null,
        recipientEmails: invoiceData.recipientEmails?.length ? invoiceData.recipientEmails : null,
        amountPaid: "0",
        reminderCount: 0,
        ...stageColumns(stage, stageBasis, staged.snapshot),
      });

      if (items && items.length > 0) {
        for (const item of items) {
          const quantity = parseNumeric(item.quantity);
          const rate = parseNumeric(item.rate);
          const amount = quantity * rate;
          
          await storage.createLineItem({
            category: item.category,
            description: item.description,
            quantity: String(quantity),
            unit: item.unit,
            rate: String(rate),
            amount: String(amount),
            isChangeOrder: item.isChangeOrder || false,
            changeOrderReason: item.changeOrderReason || null,
            section: item.section || null,
            refs: item.refs || null,
            status: item.status ?? "pending",
            jobId: invoiceData.jobId || null,
            invoiceId: invoice.id,
          });
        }
      }

      if (send) {
        const client = await storage.getClient(invoice.clientId);
        const recipients = invoiceRecipients(invoice, client);
        if (recipients.length > 0 && process.env.RESEND_API_KEY) {
          const emailResult = await sendInvoiceEmail(invoice.id, recipients, {
            apiKey: process.env.RESEND_API_KEY,
            provider: "resend",
          });
          if (emailResult.success) {
            const updated = await storage.updateInvoice(invoice.id, { status: "sent" });
            return res.status(201).json(updated);
          }
          return res.status(201).json({
            ...invoice,
            emailError: emailResult.error || "Failed to send email",
          });
        }
      }

      res.status(201).json(invoice);
    } catch (error) {
      console.error("Create invoice error:", error);
      res.status(500).json({ error: "Failed to create invoice" });
    }
  });

  // Autosave for the invoice builder: replaces a draft's header fields and
  // line items wholesale, then recalculates totals. Only drafts with no
  // payments can be rewritten this way.
  app.put("/api/invoices/:id/draft", async (req, res) => {
    try {
      const existing = await storage.getInvoice(req.params.id);
      if (!existing) return res.status(404).json({ error: "Invoice not found" });
      if (existing.status !== "draft" || Number(existing.amountPaid) > 0) {
        return res.status(409).json({ error: "Only unpaid drafts can be edited in the builder. Open the invoice to make changes." });
      }
      const parsed = createInvoiceInputSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { lineItems: rawItems, send: _send, stage = "standalone", stageBasis = null, ...invoiceData } = parsed.data;
      const staged = await resolveStage(stage, stageBasis, invoiceData.jobId ?? null, existing.id);
      if ("error" in staged) return res.status(400).json({ error: staged.error });
      const items = staged.snapshot ? [staged.snapshot.lineItem] : rawItems;

      await db.transaction(async (tx) => {
        await tx.update(invoices).set({
          clientId: invoiceData.clientId,
          jobId: invoiceData.jobId || null,
          ...stageColumns(stage, stageBasis, staged.snapshot),
          taxRate: String(parseNumeric(invoiceData.taxRate)),
          dueDate: invoiceData.dueDate,
          notes: invoiceData.notes || null,
          termsAndConditions: invoiceData.termsAndConditions || null,
          recipientEmails: invoiceData.recipientEmails?.length ? invoiceData.recipientEmails : null,
        }).where(eq(invoices.id, existing.id));
        await tx.delete(lineItems).where(eq(lineItems.invoiceId, existing.id));
        for (const item of items ?? []) {
          const quantity = parseNumeric(item.quantity);
          const rate = parseNumeric(item.rate);
          await tx.insert(lineItems).values({
            category: item.category, description: item.description, quantity: String(quantity), unit: item.unit,
            rate: String(rate), amount: String(quantity * rate), isChangeOrder: item.isChangeOrder || false,
            changeOrderReason: item.changeOrderReason || null, section: item.section || null, refs: item.refs || null,
            status: item.status ?? "pending", jobId: invoiceData.jobId || null, invoiceId: existing.id,
          });
        }
      });
      await recalcInvoiceTotals(existing.id);
      const invoice = await storage.getInvoice(existing.id);
      const invoiceLineItems = await db.select().from(lineItems).where(eq(lineItems.invoiceId, existing.id));
      res.json({ ...invoice, lineItems: invoiceLineItems });
    } catch (error) {
      console.error("Save draft error:", error);
      res.status(500).json({ error: "Failed to save draft" });
    }
  });

  app.patch("/api/invoices/:id", async (req, res) => {
    try {
      const parsed = insertInvoiceSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const existing = await storage.getInvoice(req.params.id);
      if (!existing) return res.status(404).json({ error: "Invoice not found" });
      if (existing.status === "paid") {
        return res.status(400).json({ error: "Paid invoices cannot be edited" });
      }
      await storage.updateInvoice(req.params.id, parsed.data);
      if ("taxRate" in parsed.data) await recalcInvoiceTotals(req.params.id);
      const invoice = await storage.getInvoice(req.params.id);
      res.json(invoice);
    } catch (error) {
      console.error("Update invoice error:", error);
      res.status(500).json({ error: "Failed to update invoice" });
    }
  });

  app.delete("/api/invoices/:id", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      await storage.deleteInvoice(req.params.id);
      res.status(204).end();
    } catch (error) {
      console.error("Delete invoice error:", error);
      res.status(500).json({ error: "Failed to delete invoice" });
    }
  });

  app.post("/api/invoices/:id/send", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }
      
      const client = await storage.getClient(invoice.clientId);
      const recipients = invoiceRecipients(invoice, client);
      if (recipients.length === 0) {
        return res.status(400).json({ error: "Client has no email address on file" });
      }
      if (!process.env.RESEND_API_KEY) {
        return res.status(500).json({ error: "Email service is not configured" });
      }

      const emailResult = await sendInvoiceEmail(req.params.id, recipients, {
        apiKey: process.env.RESEND_API_KEY,
        provider: "resend",
      });

      if (!emailResult.success) {
        return res.status(502).json({ error: emailResult.error || "Failed to send email" });
      }

      const updated = await storage.updateInvoice(req.params.id, {
        status: "sent",
      });

      res.json(updated);
    } catch (error) {
      console.error("Send invoice error:", error);
      res.status(500).json({ error: "Failed to send invoice" });
    }
  });

  app.post("/api/invoices/:id/send-change-order", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });

      const client = await storage.getClient(invoice.clientId);
      const recipients = invoiceRecipients(invoice, client);
      if (recipients.length === 0) {
        return res.status(400).json({ error: "Client has no email address on file" });
      }
      if (!process.env.RESEND_API_KEY) {
        return res.status(500).json({ error: "Email service is not configured" });
      }

      const result = await sendChangeOrderEmail(req.params.id, recipients, {
        apiKey: process.env.RESEND_API_KEY,
        provider: "resend",
      });

      if (!result.success) {
        return res.status(502).json({ error: result.error || "Failed to send email" });
      }

      res.json({ success: true, sentTo: recipients });
    } catch (error) {
      console.error("Send change order email error:", error);
      res.status(500).json({ error: "Failed to send change order email" });
    }
  });

  app.post("/api/invoices/:id/remind", sendDashboardReminder);

  app.post("/api/reminders/process", async (req, res) => {
    try {
      const result = await processOverdueReminders();
      res.json(result);
    } catch (error) {
      console.error("Process reminders error:", error);
      res.status(500).json({ error: "Failed to process reminders" });
    }
  });

  // Collections Agent — reminder logs per invoice
  app.get("/api/invoices/:id/reminder-logs", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      const logs = await storage.getReminderLogsByInvoice(req.params.id);
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch reminder logs" });
    }
  });

  // Collections Agent — pause / resume reminders for an invoice
  app.patch("/api/invoices/:id/collections", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      const { remindersPaused } = req.body as { remindersPaused: boolean };
      if (typeof remindersPaused !== "boolean") {
        return res.status(400).json({ error: "remindersPaused must be a boolean" });
      }
      const updated = await storage.updateInvoice(req.params.id, { remindersPaused });
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: "Failed to update collections status" });
    }
  });

  // Collections Agent — overview list of all invoices being monitored
  app.get("/api/collections", async (req, res) => {
    try {
      const today = new Date();
      const allInvoices = await db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          status: invoices.status,
          balance: invoices.balance,
          total: invoices.total,
          dueDate: invoices.dueDate,
          lastReminderSent: invoices.lastReminderSent,
          reminderCount: invoices.reminderCount,
          remindersPaused: invoices.remindersPaused,
          clientId: invoices.clientId,
          jobId: invoices.jobId,
          clientName: clients.name,
          clientPhone: clients.phone,
          clientEmail: clients.email,
          jobTitle: jobs.title,
        })
        .from(invoices)
        .leftJoin(clients, eq(invoices.clientId, clients.id))
        .leftJoin(jobs, eq(invoices.jobId, jobs.id))
        .where(
          sql`${invoices.status} IN ('sent', 'overdue', 'partial') AND ${invoices.balance}::numeric > 0 AND ${invoices.dueDate} <= ${today}`
        );

      const settings = await storage.getSettings();
      const intervals = (settings?.reminderIntervals as number[]) || [7, 14, 30];

      const result = allInvoices.map((inv) => {
        const daysOverdue = Math.floor(
          (today.getTime() - new Date(inv.dueDate).getTime()) / (1000 * 60 * 60 * 24)
        );
        const reminderCount = inv.reminderCount || 0;
        const currentStage = Math.min(reminderCount, intervals.length);
        const nextStageIdx = reminderCount;
        const nextIntervalDays = intervals[nextStageIdx] ?? null;
        const nextActionDate = nextIntervalDays != null
          ? new Date(new Date(inv.dueDate).getTime() + nextIntervalDays * 24 * 60 * 60 * 1000)
          : null;

        return {
          ...inv,
          daysOverdue,
          currentStage,
          nextActionDate: nextActionDate?.toISOString() ?? null,
        };
      });

      res.json(result);
    } catch (error) {
      console.error("Collections overview error:", error);
      res.status(500).json({ error: "Failed to fetch collections overview" });
    }
  });

  app.post("/api/invoices/:id/mark-paid", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }

      const paymentMethod = req.body.paymentMethod || "cash";
      const paymentDate = req.body.paymentDate ? new Date(req.body.paymentDate) : new Date();
      const balance = Number(invoice.balance ?? invoice.total);

      // Only create a payment record if there is still a balance owed
      if (balance > 0) {
        await storage.createPayment({
          invoiceId: invoice.id,
          amount: String(balance),
          paymentMethod,
          paymentDate,
          referenceNumber: req.body.referenceNumber || null,
          notes: req.body.notes || null,
        });
      }

      const updated = await storage.updateInvoice(req.params.id, {
        status: "paid",
        amountPaid: invoice.total,
        balance: "0",
      });

      res.json(updated);
    } catch (error) {
      console.error("Mark paid error:", error);
      res.status(500).json({ error: "Failed to mark invoice as paid" });
    }
  });

  // Change Orders
  app.get("/api/invoices/:id/change-orders", async (req, res) => {
    try {
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      const orders = await storage.getChangeOrdersByInvoice(req.params.id);
      res.json(orders);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch change orders" });
    }
  });

  app.post("/api/invoices/:id/change-orders", async (req, res) => {
    try {
      const parsed = insertChangeOrderSchema.safeParse({ ...req.body, invoiceId: req.params.id });
      if (!parsed.success) return badRequest(res, parsed.error);
      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) return res.status(404).json({ error: "Invoice not found" });
      const order = await storage.createChangeOrder(parsed.data);
      res.status(201).json(order);
    } catch (error) {
      res.status(500).json({ error: "Failed to create change order" });
    }
  });

  app.patch("/api/change-orders/:id", async (req, res) => {
    try {
      const order = await storage.getChangeOrder(req.params.id);
      if (!order) return res.status(404).json({ error: "Change order not found" });
      const parsed = insertChangeOrderSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const updated = await storage.updateChangeOrder(req.params.id, parsed.data);
      await recalcInvoiceTotals(order.invoiceId);
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: "Failed to update change order" });
    }
  });

  app.delete("/api/change-orders/:id", async (req, res) => {
    try {
      const order = await storage.getChangeOrder(req.params.id);
      if (!order) return res.status(404).json({ error: "Change order not found" });
      await storage.deleteChangeOrder(req.params.id);
      await recalcInvoiceTotals(order.invoiceId);
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete change order" });
    }
  });

  app.post("/api/invoices/:id/payments", async (req, res) => {
    try {
      const parsed = insertPaymentSchema.safeParse({ ...req.body, invoiceId: req.params.id });
      if (!parsed.success) return badRequest(res, parsed.error);

      const invoice = await storage.getInvoice(req.params.id);
      if (!invoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }

      const payment = await storage.createPayment(parsed.data);

      const newAmountPaid = Number(invoice.amountPaid) + Number(parsed.data.amount);
      const newBalance = Number(invoice.total) - newAmountPaid;
      
      await storage.updateInvoice(req.params.id, {
        amountPaid: String(newAmountPaid),
        balance: String(newBalance),
        status: statusForBalance(invoice.status === "paid" ? "paid" : "partial", newBalance, newAmountPaid),
      });

      res.status(201).json(payment);
    } catch (error) {
      console.error("Create payment error:", error);
      res.status(500).json({ error: "Failed to record payment" });
    }
  });

  // Employees
  app.get("/api/employees", async (req, res) => {
    try {
      const allEmployees = await storage.getEmployees();
      
      const now = new Date();
      const startOfPeriod = new Date(now.getFullYear(), now.getMonth(), 1);
      const endOfPeriod = new Date(now.getFullYear(), now.getMonth() + 1, 0);

      const employeesWithStats = await Promise.all(
        allEmployees.map(async (employee) => {
          const [entries, deductions, onboarding] = await Promise.all([
            storage.getTimeEntriesByEmployee(employee.id),
            storage.getDeductionsByEmployee(employee.id),
            storage.getOnboardingItems(employee.id),
          ]);
          const periodEntries = entries.filter((entry) => {
            const entryDate = new Date(entry.date);
            return entryDate >= startOfPeriod && entryDate <= endOfPeriod;
          });
          
          const hoursThisPeriod = periodEntries.reduce(
            (sum, entry) => sum + Number(entry.hoursWorked),
            0
          );
          const totalPay = estimatedPayForHours(hoursThisPeriod, employee.dayRate);
          const onboardingIncomplete = employee.status === "active" && onboarding.some(item => !item.completed);
          
          return { ...employee, hoursThisPeriod, totalPay, deductions, deductionsCount: deductions.length, onboardingIncomplete };
        })
      );

      res.json(employeesWithStats);
    } catch (error) {
      console.error("Get employees error:", error);
      res.status(500).json({ error: "Failed to get employees" });
    }
  });

  app.get("/api/employees/:id", async (req, res) => {
    try {
      const employee = await storage.getEmployee(req.params.id);
      if (!employee) {
        return res.status(404).json({ error: "Employee not found" });
      }
      res.json(employee);
    } catch (error) {
      console.error("Get employee error:", error);
      res.status(500).json({ error: "Failed to get employee" });
    }
  });

  app.post("/api/employees", async (req, res) => {
    try {
      const parsed = insertEmployeeSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const employee = await storage.createEmployee(parsed.data);
      await storage.seedDefaultOnboardingItems(employee.id);
      // Optionally add them to Gusto and send Gusto's self-onboarding invite.
      // The employee is saved either way; an invite problem is reported, not fatal.
      if (req.body?.inviteToGusto === true) {
        try {
          const invite = await inviteEmployeeToGusto(req.session.userId!, employee.id, {
            firstName: req.body.firstName, lastName: req.body.lastName,
          });
          return res.status(201).json({ ...employee, gustoInvite: invite });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Gusto invitation failed";
          return res.status(201).json({ ...employee, gustoInvite: { status: "failed", error: message } });
        }
      }
      res.status(201).json(employee);
    } catch (error) {
      console.error("Create employee error:", error);
      res.status(500).json({ error: "Failed to create employee" });
    }
  });

  // Gusto employee actions: invite (or retry), resend the invitation, take
  // over a self-onboarding, or drop a stale link.
  const gustoEmployeeAction = (label: string, run: (userId: string, employeeId: string) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.json(await run(req.session.userId!, req.params.id));
      } catch (error) {
        if (error instanceof GustoProviderError || error instanceof GustoConfigurationError) {
          const status = error instanceof GustoProviderError ? error.status : 409;
          return res.status(status >= 400 && status < 600 ? status : 502).json({ error: error.message, code: (error as GustoProviderError).code });
        }
        console.error(`${label} error:`, error);
        res.status(500).json({ error: `${label} failed` });
      }
    };
  app.post("/api/employees/:id/gusto-invite", requireAdmin, gustoEmployeeAction("Gusto invitation", (userId, id) => inviteEmployeeToGusto(userId, id)));
  app.post("/api/employees/:id/gusto-invite/resend", requireAdmin, gustoEmployeeAction("Resending the Gusto invitation", resendGustoInvitation));
  app.post("/api/employees/:id/gusto-onboarding/take-over", requireAdmin, gustoEmployeeAction("Taking over Gusto onboarding", takeOverGustoOnboarding));
  app.delete("/api/employees/:id/gusto-link", requireAdmin, gustoEmployeeAction("Unlinking from Gusto", (_userId, id) => unlinkGustoEmployee(id)));
  app.delete("/api/employees/:id/everywhere", requireAdmin, gustoEmployeeAction("Removing the employee", removeEmployeeEverywhere));

  app.patch("/api/employees/:id", async (req, res) => {
    try {
      const parsed = insertEmployeeSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const employee = await storage.updateEmployee(req.params.id, parsed.data);
      if (!employee) {
        return res.status(404).json({ error: "Employee not found" });
      }
      res.json(employee);
    } catch (error) {
      console.error("Update employee error:", error);
      res.status(500).json({ error: "Failed to update employee" });
    }
  });

  app.delete("/api/employees/:id", async (req, res) => {
    try {
      await storage.deleteEmployee(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Delete employee error:", error);
      res.status(500).json({ error: "Failed to delete employee" });
    }
  });

  // Employee Assignments
  app.get("/api/jobs/:id/assignments", async (req, res) => {
    try {
      const assignments = await storage.getAssignmentsByJob(req.params.id);
      res.json(assignments);
    } catch (error) {
      console.error("Get assignments error:", error);
      res.status(500).json({ error: "Failed to get assignments" });
    }
  });

  app.put("/api/jobs/:id/assignments", async (req, res) => {
    try {
      const { employeeIds } = req.body;
      if (!Array.isArray(employeeIds)) {
        return res.status(400).json({ error: "employeeIds must be an array" });
      }
      await storage.setJobAssignments(req.params.id, employeeIds);
      const assignments = await storage.getAssignmentsByJob(req.params.id);
      res.json(assignments);
    } catch (error) {
      console.error("Set assignments error:", error);
      res.status(500).json({ error: "Failed to update assignments" });
    }
  });

  // Time Entries
  app.get("/api/time-entries", async (req, res) => {
    try {
      const allEntries = await storage.getTimeEntries();
      const entriesWithRelations = await Promise.all(
        allEntries.map(async (entry) => {
          const employee = await storage.getEmployee(entry.employeeId);
          const job = entry.jobId ? await storage.getJob(entry.jobId) : null;
          return { ...entry, employee, job };
        })
      );
      res.json(entriesWithRelations);
    } catch (error) {
      console.error("Get time entries error:", error);
      res.status(500).json({ error: "Failed to get time entries" });
    }
  });

  app.post("/api/time-entries", async (req, res) => {
    try {
      const parsed = insertTimeEntrySchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);

      const { employeeId, date, hoursWorked } = parsed.data;
      // Entry dates are calendar days encoded as UTC; don't use the server's local day.
      const day = calendarDay(date);

      const employeeEntries = await storage.getTimeEntriesByEmployee(employeeId);
      const sameDayEntries = employeeEntries.filter((e) => calendarDay(e.date) === day);

      const existingTotal = sameDayEntries.reduce((sum, e) => sum + parseFloat(e.hoursWorked), 0);
      const newHours = parseFloat(String(hoursWorked));
      const newTotal = existingTotal + newHours;

      if (newTotal > 24) {
        return res.status(400).json({
          error: `This entry would bring the daily total to ${newTotal.toFixed(2)} hours for this employee, exceeding the 24-hour limit. They already have ${existingTotal.toFixed(2)} hours logged on this date.`,
        });
      }

      const entry = await storage.createTimeEntry(parsed.data);
      res.status(201).json(entry);
    } catch (error) {
      console.error("Create time entry error:", error);
      res.status(500).json({ error: "Failed to create time entry" });
    }
  });

  app.delete("/api/time-entries/:id", async (req, res) => {
    try {
      await storage.deleteTimeEntry(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Delete time entry error:", error);
      res.status(500).json({ error: "Failed to delete time entry" });
    }
  });

  // SMS Attempts log (manager view)
  app.get("/api/sms/attempts", async (_req, res) => {
    try {
      const attempts = await storage.getSmsAttempts();
      res.json(attempts);
    } catch (error) {
      console.error("Get SMS attempts error:", error);
      res.status(500).json({ error: "Failed to get SMS attempts" });
    }
  });

  // Payroll Records
  app.get("/api/payroll-records", async (req, res) => {
    try {
      const records = await storage.getPayrollRecords();
      const userId = req.session.userId;
      const enriched = await Promise.all(
        records.map(async (r) => {
          const employee = await storage.getEmployee(r.employeeId);
          let hasDirectDeposit = false;
          if (userId && r.employeeId) {
            const bankAccount = await storage.getBankAccountByEntity(userId, "employee", r.employeeId);
            hasDirectDeposit = !!bankAccount;
          }
          return { ...r, employee, hasDirectDeposit };
        })
      );
      res.json(enriched);
    } catch (error) {
      console.error("Get payroll records error:", error);
      res.status(500).json({ error: "Failed to get payroll records" });
    }
  });

  // Payroll Worksheets — manually prepared values to enter and confirm in Gusto.
  app.get("/api/payroll-worksheets", requireAuth, requireAdmin, async (_req, res) => {
    try {
      res.json(await storage.getPayrollWorksheets());
    } catch (error) {
      console.error("Get payroll worksheets error:", error);
      res.status(500).json({ error: "Failed to get payroll worksheets" });
    }
  });

  app.get("/api/payroll-worksheets/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const worksheet = await storage.getPayrollWorksheet(req.params.id);
      if (!worksheet) return res.status(404).json({ error: "Payroll worksheet not found" });
      res.json(worksheet);
    } catch (error) {
      console.error("Get payroll worksheet error:", error);
      res.status(500).json({ error: "Failed to get payroll worksheet" });
    }
  });

  app.post("/api/payroll-worksheets", requireAuth, requireAdmin, async (req, res) => {
    try {
      const parsed = insertPayrollWorksheetSchema.safeParse({
        ...req.body,
        gustoDeductionsBreakdown:
          req.body.gustoDeductionsBreakdown ?? req.body.adpDeductionsBreakdown,
      });
      if (!parsed.success) return badRequest(res, parsed.error);
      if (!validWorksheetPeriod(parsed.data.periodStart, parsed.data.periodEnd)) {
        return res.status(400).json({ error: "periodEnd must be on or after periodStart" });
      }
      const employee = await storage.getEmployee(parsed.data.employeeId);
      if (!employee) return res.status(400).json({ error: "Employee not found" });

      const gustoDeductionsBreakdown = parsed.data.gustoDeductionsBreakdown as GustoDeduction[];
      const totals = calculatePayrollWorksheetTotals(
        parsed.data.daysWorked,
        parsed.data.dailyGross,
        gustoDeductionsBreakdown,
      );
      if (Number(totals.totalDeductions) > Number(totals.grossPay)) {
        return res.status(400).json({ error: "Deductions cannot exceed gross pay" });
      }
      const worksheet = await storage.createPayrollWorksheet({
        employeeId: parsed.data.employeeId,
        periodStart: worksheetDateOnly(parsed.data.periodStart),
        periodEnd: worksheetDateOnly(parsed.data.periodEnd),
        payDate: worksheetDateOnly(parsed.data.payDate),
        daysWorked: parsed.data.daysWorked,
        dailyGross: parsed.data.dailyGross,
        gustoDeductionsBreakdown,
        ...totals,
        status: "draft",
        createdByUserId: req.session.userId!,
      });
      res.status(201).json(worksheet);
    } catch (error) {
      console.error("Create payroll worksheet error:", error);
      res.status(500).json({ error: "Failed to create payroll worksheet" });
    }
  });

  app.patch("/api/payroll-worksheets/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
      const parsed = updatePayrollWorksheetSchema.safeParse({
        ...req.body,
        gustoDeductionsBreakdown:
          req.body.gustoDeductionsBreakdown ?? req.body.adpDeductionsBreakdown,
      });
      if (!parsed.success) return badRequest(res, parsed.error);
      const existing = await storage.getPayrollWorksheet(req.params.id);
      if (!existing) return res.status(404).json({ error: "Payroll worksheet not found" });
      if (existing.status === "confirmed") {
        return res.status(409).json({ error: "Confirmed payroll worksheets cannot be edited" });
      }

      const employeeId = parsed.data.employeeId ?? existing.employeeId;
      if (employeeId !== existing.employeeId && !(await storage.getEmployee(employeeId))) {
        return res.status(400).json({ error: "Employee not found" });
      }
      const periodStart = parsed.data.periodStart ?? new Date(`${existing.periodStart}T00:00:00.000Z`);
      const periodEnd = parsed.data.periodEnd ?? new Date(`${existing.periodEnd}T00:00:00.000Z`);
      const payDate = parsed.data.payDate ?? new Date(`${existing.payDate}T00:00:00.000Z`);
      if (!validWorksheetPeriod(periodStart, periodEnd)) {
        return res.status(400).json({ error: "periodEnd must be on or after periodStart" });
      }
      const daysWorked = parsed.data.daysWorked ?? existing.daysWorked;
      const dailyGross = parsed.data.dailyGross ?? existing.dailyGross;
      const gustoDeductionsBreakdown = (parsed.data.gustoDeductionsBreakdown ??
        existing.gustoDeductionsBreakdown) as GustoDeduction[];
      const totals = calculatePayrollWorksheetTotals(daysWorked, dailyGross, gustoDeductionsBreakdown);
      if (Number(totals.totalDeductions) > Number(totals.grossPay)) {
        return res.status(400).json({ error: "Deductions cannot exceed gross pay" });
      }
      const worksheet = await storage.updateUnconfirmedPayrollWorksheet(req.params.id, {
        employeeId,
        periodStart: worksheetDateOnly(periodStart),
        periodEnd: worksheetDateOnly(periodEnd),
        payDate: worksheetDateOnly(payDate),
        daysWorked,
        dailyGross,
        gustoDeductionsBreakdown,
        ...totals,
      });
      if (!worksheet) return res.status(409).json({ error: "Confirmed payroll worksheets cannot be edited" });
      res.json(worksheet);
    } catch (error) {
      console.error("Update payroll worksheet error:", error);
      res.status(500).json({ error: "Failed to update payroll worksheet" });
    }
  });

  app.post("/api/payroll-worksheets/:id/export", requireAuth, requireAdmin, async (req, res) => {
    try {
      const existing = await storage.getPayrollWorksheet(req.params.id);
      if (!existing) return res.status(404).json({ error: "Payroll worksheet not found" });
      if (existing.status === "confirmed") {
        return res.status(409).json({ error: "Confirmed payroll worksheets cannot be changed" });
      }
      const worksheet = await storage.updateUnconfirmedPayrollWorksheet(existing.id, {
        status: "exported",
        exportedAt: new Date(),
      });
      if (!worksheet) return res.status(409).json({ error: "Confirmed payroll worksheets cannot be changed" });
      res.json(worksheet);
    } catch (error) {
      console.error("Export payroll worksheet error:", error);
      res.status(500).json({ error: "Failed to mark payroll worksheet exported" });
    }
  });

  app.post("/api/payroll-worksheets/:id/confirm", requireAuth, requireAdmin, async (req, res) => {
    try {
      const parsed = confirmPayrollWorksheetSchema.safeParse({
        ...req.body,
        gustoConfirmationReference:
          req.body.gustoConfirmationReference ?? req.body.adpConfirmationReference,
        gustoConfirmationNotes:
          req.body.gustoConfirmationNotes ?? req.body.adpConfirmationNotes,
      });
      if (!parsed.success) return badRequest(res, parsed.error);
      const existing = await storage.getPayrollWorksheet(req.params.id);
      if (!existing) return res.status(404).json({ error: "Payroll worksheet not found" });
      if (existing.status === "confirmed") {
        return res.status(409).json({ error: "Payroll worksheet is already confirmed" });
      }
      const worksheet = await storage.updateUnconfirmedPayrollWorksheet(existing.id, {
        status: "confirmed",
        gustoConfirmationReference: parsed.data.gustoConfirmationReference,
        gustoConfirmedAt: parsed.data.gustoConfirmedAt ?? new Date(),
        gustoConfirmationNotes: parsed.data.gustoConfirmationNotes ?? null,
        confirmedByUserId: req.session.userId!,
      });
      if (!worksheet) return res.status(409).json({ error: "Payroll worksheet is already confirmed" });
      res.json({
        ...worksheet,
        adpConfirmationReference: worksheet.gustoConfirmationReference,
        adpConfirmedAt: worksheet.gustoConfirmedAt,
        adpConfirmationNotes: worksheet.gustoConfirmationNotes,
      });
    } catch (error) {
      console.error("Confirm payroll worksheet error:", error);
      res.status(500).json({ error: "Failed to confirm payroll worksheet" });
    }
  });

  // ── Payroll Settings ─────────────────────────────────────────────────────
  app.get("/api/payroll-settings", requireAuth, async (_req, res) => {
    try {
      let ps = await storage.getPayrollSettings();
      if (!ps) ps = await storage.upsertPayrollSettings({ payFrequency: "biweekly" });
      res.json(ps);
    } catch (err) {
      res.status(500).json({ error: "Failed to get payroll settings" });
    }
  });

  app.patch("/api/payroll-settings", requireAuth, async (req, res) => {
    try {
      const freq = req.body?.payFrequency;
      const allowed = ["weekly","biweekly","semimonthly","monthly"];
      if (freq && !allowed.includes(freq)) return res.status(400).json({ error: "Invalid payFrequency" });
      const ps = await storage.upsertPayrollSettings(freq ? { payFrequency: freq } : {});
      res.json(ps);
    } catch (err) {
      res.status(500).json({ error: "Failed to update payroll settings" });
    }
  });

  // ── Employee Deductions ───────────────────────────────────────────────────
  app.get("/api/employees/:id/deductions", requireAuth, async (req, res) => {
    try {
      const deductions = await storage.getDeductionsByEmployee(req.params.id);
      res.json(deductions);
    } catch (err) {
      res.status(500).json({ error: "Failed to get deductions" });
    }
  });

  app.post("/api/employees/:id/deductions", requireAuth, async (req, res) => {
    try {
      const { label, deductionType, amount, category, active } = req.body;
      if (!label || !amount) return res.status(400).json({ error: "label and amount are required" });
      const deduction = await storage.createDeduction({
        employeeId: req.params.id,
        label,
        deductionType: deductionType ?? "fixed",
        amount: String(amount),
        category: category ?? "other",
        active: active !== false,
      });
      res.status(201).json(deduction);
    } catch (err) {
      res.status(500).json({ error: "Failed to create deduction" });
    }
  });

  app.patch("/api/employees/:empId/deductions/:id", requireAuth, async (req, res) => {
    try {
      const updates: Record<string, unknown> = {};
      const allowed = ["label","deductionType","amount","category","active"];
      allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
      if (updates.amount) updates.amount = String(updates.amount);
      const d = await storage.updateDeduction(req.params.id, updates as any);
      if (!d) return res.status(404).json({ error: "Deduction not found" });
      res.json(d);
    } catch (err) {
      res.status(500).json({ error: "Failed to update deduction" });
    }
  });

  app.delete("/api/employees/:empId/deductions/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteDeduction(req.params.id);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: "Failed to delete deduction" });
    }
  });

  // ── Employee Onboarding Items ──────────────────────────────────────────────
  app.get("/api/employees/:id/onboarding", requireAuth, async (req, res) => {
    try {
      const items = await storage.getOnboardingItems(req.params.id);
      res.json(items);
    } catch (err) {
      res.status(500).json({ error: "Failed to get onboarding items" });
    }
  });

  app.post("/api/employees/:id/onboarding", requireAuth, async (req, res) => {
    try {
      const { label } = req.body;
      if (!label || typeof label !== "string" || !label.trim()) {
        return res.status(400).json({ error: "label is required" });
      }
      const existing = await storage.getOnboardingItems(req.params.id);
      const item = await storage.upsertOnboardingItem({
        employeeId: req.params.id,
        label: label.trim(),
        completed: false,
        completedDate: null,
        sortOrder: existing.length,
      });
      res.status(201).json(item);
    } catch (err) {
      res.status(500).json({ error: "Failed to create onboarding item" });
    }
  });

  app.patch("/api/employees/:empId/onboarding/:id", requireAuth, async (req, res) => {
    try {
      const { completed, label } = req.body;
      const updates: Partial<{ label: string; completed: boolean; completedDate: Date | null }> = {};
      if (label !== undefined) updates.label = String(label);
      if (completed !== undefined) {
        updates.completed = !!completed;
        updates.completedDate = completed ? new Date() : null;
      }
      const item = await storage.updateOnboardingItem(req.params.id, req.params.empId, updates);
      if (!item) return res.status(404).json({ error: "Onboarding item not found" });
      res.json(item);
    } catch (err) {
      res.status(500).json({ error: "Failed to update onboarding item" });
    }
  });

  app.delete("/api/employees/:empId/onboarding/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteOnboardingItem(req.params.id, req.params.empId);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: "Failed to delete onboarding item" });
    }
  });

  // ── Flat deduction aliases (PATCH/DELETE /api/employee-deductions/:id) ────
  app.patch("/api/employee-deductions/:id", requireAuth, async (req, res) => {
    try {
      const updates: Record<string, unknown> = {};
      const allowed = ["label","deductionType","amount","category","active"];
      allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
      if (updates.amount) updates.amount = String(updates.amount);
      const d = await storage.updateDeduction(req.params.id, updates as any);
      if (!d) return res.status(404).json({ error: "Deduction not found" });
      res.json(d);
    } catch (err) {
      res.status(500).json({ error: "Failed to update deduction" });
    }
  });

  app.delete("/api/employee-deductions/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteDeduction(req.params.id);
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ error: "Failed to delete deduction" });
    }
  });

  // ── Tax-withholding helper ────────────────────────────────────────────────
  function calcFederalTax(annualGross: number, filingStatus: string): number {
    const stdDeduction = filingStatus === "married" ? 29200 : filingStatus === "head_of_household" ? 21900 : 14600;
    const taxable = Math.max(0, annualGross - stdDeduction);
    let tax = 0;
    if (filingStatus === "married") {
      const brackets = [[0,23200,.10],[23200,94300,.12],[94300,201050,.22],[201050,383900,.24],[383900,487450,.32],[487450,731200,.35],[731200,Infinity,.37]];
      for (const [lo, hi, r] of brackets) {
        if (taxable <= lo) break;
        tax += (Math.min(taxable, hi as number) - lo) * r;
      }
    } else {
      const brackets = [[0,11600,.10],[11600,47150,.12],[47150,100525,.22],[100525,191950,.24],[191950,243725,.32],[243725,609350,.35],[609350,Infinity,.37]];
      for (const [lo, hi, r] of brackets) {
        if (taxable <= lo) break;
        tax += (Math.min(taxable, hi as number) - lo) * r;
      }
    }
    return tax;
  }

  const STATE_RATES: Record<string,number> = {
    TX:0, FL:0, WA:0, NV:0, WY:0, SD:0, AK:0, TN:0, NH:0,
    CA:.093, NY:.0685, OR:.099, MN:.0985, HI:.11,
    MA:.05, IL:.0495, CO:.044, PA:.0307, MI:.0425, GA:.055,
  };

  function calcStateTax(annualGross: number, stateCode: string): number {
    const rate = STATE_RATES[stateCode?.toUpperCase()] ?? 0.05;
    return annualGross * rate;
  }

  // Compute per-period OT breakdown by ISO work week (Mon–Sun)
  function computeOvertimeBreakdown(entries: { date: string | Date; hoursWorked: string | number }[], dayRate: number) {
    const byWeek = new Map<string, number>();
    for (const e of entries) {
      const d = new Date(e.date);
      const day = d.getUTCDay(); // 0=Sun,1=Mon,...
      const mondayOffset = (day === 0 ? -6 : 1 - day);
      const monday = new Date(d);
      monday.setUTCDate(d.getUTCDate() + mondayOffset);
      const weekKey = monday.toISOString().slice(0,10);
      byWeek.set(weekKey, (byWeek.get(weekKey) ?? 0) + Number(e.hoursWorked));
    }
    let regularHours = 0, overtimeHours = 0;
    for (const wkHours of byWeek.values()) {
      regularHours += Math.min(wkHours, 40);
      overtimeHours += Math.max(0, wkHours - 40);
    }
    // dayRate is per day; pay hours at the derived hourly rate, overtime at 1.5×.
    const hourly = hourlyRateFromDayRate(dayRate);
    const regularPay = regularHours * hourly;
    const overtimePay = overtimeHours * hourly * 1.5;
    const grossPay = regularPay + overtimePay;
    return { regularHours, overtimeHours, regularPay, overtimePay, grossPay };
  }

  // Run payroll for a date range — creates one record per active employee
  app.post("/api/payroll-records/run", async (req, res) => {
    try {
      const { periodStart, periodEnd } = req.body;
      if (!periodStart || !periodEnd) {
        return res.status(400).json({ error: "periodStart and periodEnd are required" });
      }
      const start = new Date(periodStart);
      const end = new Date(periodEnd);
      if (isNaN(start.getTime()) || isNaN(end.getTime()) || start >= end) {
        return res.status(400).json({ error: "Invalid date range" });
      }

      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      if (start > today) {
        return res.status(400).json({ error: "periodStart cannot be in the future" });
      }

      const existingRecords = await storage.getPayrollRecords();
      const overlap = existingRecords.find((r) => {
        const rStart = new Date(r.periodStart);
        const rEnd = new Date(r.periodEnd);
        return rStart < end && rEnd > start;
      });
      if (overlap) {
        return res.status(400).json({ error: "This period overlaps with an already-processed payroll period" });
      }

      const activeEmployees = (await storage.getEmployees()).filter((e) => e.status === "active");
      const periodEntries = await storage.getTimeEntriesByPeriod(start, end);
      const periodDays = Math.max(1, (end.getTime() - start.getTime()) / 864e5);

      const created = await Promise.all(
        activeEmployees
          .map(async (emp) => {
            const empEntries = periodEntries.filter((e) => e.employeeId === emp.id);
            const dayRate = Number(emp.dayRate);
            const isSalary = emp.payType === "salary";
            const is1099 = emp.employmentType === "1099";

            // ── Hours and gross pay ──
            let grossPay: number, regularHours: number, overtimeHours: number, regularPay: number, overtimePay: number, totalHours: number;
            if (isSalary) {
              const annual = Number(emp.annualSalary ?? 0);
              grossPay = annual * (periodDays / 365);
              totalHours = empEntries.reduce((s, e) => s + Number(e.hoursWorked), 0);
              regularHours = totalHours; overtimeHours = 0; regularPay = grossPay; overtimePay = 0;
            } else {
              const ot = computeOvertimeBreakdown(empEntries as any, dayRate);
              ({ regularHours, overtimeHours, regularPay, overtimePay, grossPay } = ot);
              totalHours = regularHours + overtimeHours;
            }

            if (totalHours === 0 && !isSalary) return null;

            // ── Deductions ──
            const empDeductions = await storage.getDeductionsByEmployee(emp.id);
            const activeDeductions = empDeductions.filter(d => d.active);
            const deductionsBreakdown: { label: string; amount: number; category: string }[] = [];
            let totalDeductionAmount = 0;
            for (const d of activeDeductions) {
              const amt = d.deductionType === "percent"
                ? grossPay * (Number(d.amount) / 100)
                : Number(d.amount);
              deductionsBreakdown.push({ label: d.label, amount: amt, category: d.category });
              totalDeductionAmount += amt;
            }

            // ── Tax withholding (W-2 only) ──
            let taxWithheld = 0;
            if (!is1099) {
              const allowanceValue = 4300 * (emp.taxAllowances ?? 0);
              const annualGross = grossPay * (365 / periodDays);
              const adjustedAnnual = Math.max(0, annualGross - allowanceValue);
              const annualFederal = calcFederalTax(adjustedAnnual, emp.filingStatus ?? "single");
              const annualState = calcStateTax(adjustedAnnual, emp.stateCode ?? "CA");
              const annualTax = annualFederal + annualState;
              taxWithheld = Math.max(0, annualTax * (periodDays / 365));
            }

            const netPay = Math.max(0, grossPay - totalDeductionAmount - taxWithheld);

            return storage.createPayrollRecord({
              employeeId: emp.id,
              periodStart: start,
              periodEnd: end,
              totalHours: String(totalHours),
              regularHours: String(regularHours),
              overtimeHours: String(overtimeHours),
              dayRate: String(dayRate),
              regularPay: String(regularPay),
              overtimePay: String(overtimePay),
              grossPay: String(grossPay),
              taxWithheld: String(taxWithheld),
              deductions: String(totalDeductionAmount),
              deductionsBreakdown,
              netPay: String(netPay),
              status: "pending",
            });
          })
          .filter(Boolean)
      );

      const results = (await Promise.all(created)).filter(Boolean);
      res.status(201).json(results);
    } catch (error) {
      console.error("Run payroll error:", error);
      res.status(500).json({ error: "Failed to run payroll" });
    }
  });

  // Bulk mark all pending records in a pay period as paid
  app.post("/api/payroll-records/mark-all-paid", requireAuth, async (req, res) => {
    try {
      const { periodStart, periodEnd } = req.body;
      if (!periodStart || !periodEnd) return res.status(400).json({ error: "periodStart and periodEnd required" });
      const count = await storage.markAllPayrollPeriodPaid(new Date(periodStart), new Date(periodEnd));
      res.json({ ok: true, count });
    } catch (error) {
      console.error("Mark all paid error:", error);
      res.status(500).json({ error: "Failed to mark payroll as paid" });
    }
  });

  app.patch("/api/payroll-records/:id", async (req, res) => {
    try {
      const parsed = insertPayrollRecordSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const updates: Record<string, unknown> = {};
      if (req.body.status) updates.status = req.body.status;
      if (req.body.status === "paid") updates.paidDate = new Date();
      const record = await storage.updatePayrollRecord(req.params.id, updates as Parameters<typeof storage.updatePayrollRecord>[1]);
      if (!record) return res.status(404).json({ error: "Payroll record not found" });
      res.json(record);
    } catch (error) {
      console.error("Update payroll record error:", error);
      res.status(500).json({ error: "Failed to update payroll record" });
    }
  });

  app.delete("/api/payroll-records/:id", async (req, res) => {
    try {
      await storage.updatePayrollRecord(req.params.id, { status: "pending" });
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete payroll record" });
    }
  });

  // Invites (admin only)
  app.get("/api/invites", async (req, res) => {
    try {
      const user = await storage.getUser(req.session.userId!);
      if (!user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
      const all = await storage.getInvites();
      res.json(all);
    } catch (error) {
      res.status(500).json({ error: "Failed to get invites" });
    }
  });

  app.post("/api/invites", async (req, res) => {
    try {
      const user = await storage.getUser(req.session.userId!);
      if (!user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
      const { label } = req.body;
      const code = Array.from({ length: 8 }, () =>
        "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]
      ).join("");
      const invite = await storage.createInvite(code, label || undefined);
      res.status(201).json(invite);
    } catch (error) {
      res.status(500).json({ error: "Failed to create invite" });
    }
  });

  app.delete("/api/invites/:id", async (req, res) => {
    try {
      const user = await storage.getUser(req.session.userId!);
      if (!user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
      await storage.deleteInvite(req.params.id);
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete invite" });
    }
  });

  // Team members and admin role (admin only)
  app.get("/api/users", requireAdmin, async (_req, res) => {
    try {
      res.json(await storage.listTeamMembers());
    } catch (error) {
      res.status(500).json({ error: "Failed to get team members" });
    }
  });

  app.patch("/api/users/:id/admin", requireAdmin, async (req, res) => {
    if (typeof req.body?.isAdmin !== "boolean") {
      return res.status(400).json({ error: "isAdmin must be true or false" });
    }
    try {
      const result = await storage.setUserAdmin(req.params.id, req.body.isAdmin);
      if (result === "not_found") return res.status(404).json({ error: "User not found" });
      if (result === "last_admin") {
        return res.status(409).json({ error: "There must be at least one admin. Make someone else an admin first." });
      }
      res.json({ id: req.params.id, isAdmin: req.body.isAdmin });
    } catch (error) {
      res.status(500).json({ error: "Failed to update admin access" });
    }
  });

  // Admins set the email a team member's password reset and Google sign-in use.
  app.patch("/api/users/:id", requireAdmin, async (req, res) => {
    const parsed = z.object({ email: z.string().trim().email("Enter a valid email address").max(254).nullable() }).safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      const result = await storage.updateTeamMemberEmail(req.params.id, parsed.data.email);
      if (result === "not_found") return res.status(404).json({ error: "User not found" });
      if (result === "taken") return res.status(409).json({ error: "Another person already signs in with that email." });
      res.json({ id: req.params.id, email: parsed.data.email });
    } catch (error) {
      console.error("Update team member email error:", error);
      res.status(500).json({ error: "Failed to update email" });
    }
  });

  // ── Inbox (Gmail) ─────────────────────────────────────────────────────────
  //
  // Each user connects their own Gmail (per-user OAuth). Actions that touch
  // every user's inbox, such as syncing all connected users, are admin-only.

  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    storage.getUser(req.session.userId!).then((user) => {
      if (!user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
      next();
    }).catch(() => res.status(500).json({ error: "Auth check failed" }));
  }

  // ── Per-user Google Docs OAuth and read-only document access ──────────────

  app.get("/api/google-docs/auth", requireAuth, (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(503).json({ error: "Google OAuth not configured" });
    }
    const crypto = require("crypto") as typeof import("crypto");
    const state = crypto.randomBytes(16).toString("hex");
    req.session.googleDocsOAuthState = state;
    req.session.googleDocsReturnPath = "/invoices/new";
    try {
      res.redirect(buildGoogleDocsAuthUrl(state));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not connect Google Docs";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/google-docs/callback", async (req, res) => {
    const { code, state, error } = req.query as Record<string, string>;
    let baseUrl: string;
    try {
      baseUrl = getGoogleDocsPublicBaseUrl();
    } catch (configurationError) {
      const message = configurationError instanceof Error
        ? configurationError.message
        : "Google Docs OAuth is not configured";
      console.error("Google Docs OAuth configuration error:", configurationError);
      return res.status(500).json({ error: message });
    }
    const returnPath = req.session.googleDocsReturnPath === "/invoices/new"
      ? "/invoices/new"
      : "/invoices/new";

    if (!req.session.userId) {
      return res.redirect(`${baseUrl}/login?error=session_expired`);
    }
    if (!state || state !== req.session.googleDocsOAuthState) {
      return res.redirect(`${baseUrl}${returnPath}?google_docs_error=invalid_state`);
    }
    delete req.session.googleDocsOAuthState;
    delete req.session.googleDocsReturnPath;

    if (error) {
      return res.redirect(`${baseUrl}${returnPath}?google_docs_error=${encodeURIComponent(error)}`);
    }
    if (!code) {
      return res.redirect(`${baseUrl}${returnPath}?google_docs_error=missing_code`);
    }

    try {
      const tokens = await exchangeGoogleDocsCode(code);
      await storage.saveGoogleDocsToken(req.session.userId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        googleEmail: tokens.email,
      });
      res.redirect(`${baseUrl}${returnPath}?google_docs_connected=1`);
    } catch (callbackError) {
      console.error("Google Docs OAuth callback error:", callbackError);
      const message = callbackError instanceof Error ? callbackError.message : "oauth_failed";
      res.redirect(`${baseUrl}${returnPath}?google_docs_error=${encodeURIComponent(message)}`);
    }
  });

  app.get("/api/google-docs/status", requireAuth, async (req, res) => {
    try {
      const connected = await isUserGoogleDocsConnected(req.session.userId!);
      const email = connected ? await getUserGoogleDocsEmail(req.session.userId!) : null;
      res.json({ connected, email });
    } catch {
      res.json({ connected: false, email: null });
    }
  });

  app.get("/api/google-docs/documents", requireAuth, async (req, res) => {
    const parsedQuery = z.object({
      search: z.string().max(100).optional().default(""),
    }).safeParse(req.query);
    if (!parsedQuery.success) return badRequest(res, parsedQuery.error);

    try {
      const documents = await listGoogleDocs(req.session.userId!, parsedQuery.data.search);
      res.json(documents);
    } catch (documentsError) {
      const message = documentsError instanceof Error
        ? documentsError.message
        : "Failed to list Google Docs";
      const status = /not connected|expired|reconnect/i.test(message) ? 401
        : /unavailable/i.test(message) ? 403
        : 500;
      if (status === 500) console.error("Google Docs list error:", documentsError);
      res.status(status).json({ error: message });
    }
  });

  app.delete("/api/google-docs/disconnect", requireAuth, async (req, res) => {
    try {
      await storage.deleteGoogleDocsToken(req.session.userId!);
      res.json({ disconnected: true });
    } catch (disconnectError) {
      console.error("Google Docs disconnect error:", disconnectError);
      res.status(500).json({ error: "Failed to disconnect Google Docs" });
    }
  });

  // ── Per-user Gmail OAuth ──────────────────────────────────────────────────

  // Redirect user's browser to Google OAuth consent screen
  app.get("/api/gmail/auth", requireAuth, (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return res.status(503).json({ error: "Google OAuth not configured" });
    }
    const crypto = require("crypto") as typeof import("crypto");
    const state = crypto.randomBytes(16).toString("hex");
    const callbackUrl = getGmailCallbackUrl(getPublicBase(req));
    req.session.gmailOAuthState = state;
    req.session.gmailReturnPath = req.query.returnTo === "/gmail-todos" ? "/gmail-todos" : "/inbox-tasks";
    req.session.gmailOAuthCallbackUrl = callbackUrl;
    try {
      const authUrl = buildGmailAuthUrl(state, callbackUrl);
      res.redirect(authUrl);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Google redirects here after user consents
  app.get("/api/gmail/callback", async (req, res) => {
    const { code, state, error } = req.query as Record<string, string>;
    const baseUrl = getPublicBase(req);
    const returnPath = req.session.gmailReturnPath === "/gmail-todos" ? "/gmail-todos" : "/inbox-tasks";
    const callbackUrl = req.session.gmailOAuthCallbackUrl || getGmailCallbackUrl(baseUrl);
    const clearCachedTasksAfterOAuthFailure = async () => {
      if (!req.session.userId) return;
      try {
        await storage.deleteUserInboxTasks(req.session.userId);
      } catch (clearError) {
        console.error("Failed to clear cached Gmail tasks after OAuth failure:", clearError);
      }
    };

    // CSRF check — state must match what we stored in session
    if (!req.session.userId) {
      return res.redirect(`${baseUrl}/login?error=session_expired`);
    }
    if (!state || state !== req.session.gmailOAuthState) {
      return res.redirect(`${baseUrl}${returnPath}?gmail_error=invalid_state`);
    }
    delete req.session.gmailOAuthState;
    delete req.session.gmailReturnPath;
    delete req.session.gmailOAuthCallbackUrl;

    if (error) {
      await clearCachedTasksAfterOAuthFailure();
      return res.redirect(`${baseUrl}${returnPath}?gmail_error=${encodeURIComponent(error)}`);
    }

    try {
      const tokens = await exchangeGmailCode(code, callbackUrl);
      await storage.saveGoogleToken(req.session.userId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        gmailEmail: tokens.email,
      });
      res.redirect(`${baseUrl}${returnPath}?gmail_connected=1`);
    } catch (err: any) {
      console.error("Gmail OAuth callback error:", err);
      await clearCachedTasksAfterOAuthFailure();
      res.redirect(`${baseUrl}${returnPath}?gmail_error=${encodeURIComponent(err.message)}`);
    }
  });

  // Per-user Gmail connection status — returns { connected, email }
  app.get("/api/gmail/status", requireAuth, async (req, res) => {
    try {
      const connected = await isUserGmailConnected(req.session.userId!);
      const email = connected ? await getUserGmailEmail(req.session.userId!) : null;
      res.json({ connected, email });
    } catch {
      res.json({ connected: false, email: null });
    }
  });

  // Available Gmail labels for the connected user
  app.get("/api/gmail/labels", requireAuth, async (req, res) => {
    try {
      const labels = await fetchGmailLabelsForUser(req.session.userId!);
      res.json(labels);
    } catch (err) {
      const msg = String(err);
      if (msg.includes("not connected") || msg.includes("expired")) {
        return res.status(401).json({ error: "Gmail not connected", code: "NOT_CONNECTED" });
      }
      console.error("Gmail labels error:", err);
      res.status(500).json({ error: "Failed to fetch Gmail labels" });
    }
  });

  // Get the user's current label filter selection
  app.get("/api/gmail/sync-labels", requireAuth, async (req, res) => {
    try {
      const labels = await storage.getSyncLabels(req.session.userId!);
      res.json({ labels });
    } catch (err) {
      res.status(500).json({ error: "Failed to read sync labels" });
    }
  });

  // Save the user's label filter selection
  app.patch("/api/gmail/sync-labels", requireAuth, async (req, res) => {
    const { labels } = req.body as { labels?: unknown };
    if (!Array.isArray(labels) || labels.length === 0 || labels.some((l) => typeof l !== "string")) {
      return res.status(400).json({ error: "labels must be a non-empty array of strings" });
    }
    try {
      await storage.saveSyncLabels(req.session.userId!, labels as string[]);
      res.json({ labels });
    } catch (err) {
      console.error("Save sync labels error:", err);
      res.status(500).json({ error: "Failed to save sync labels" });
    }
  });

  // Disconnect — revokes the Google OAuth grant and clears the user's inbox cache
  app.delete("/api/gmail/disconnect", requireAuth, async (req, res) => {
    try {
      await revokeUserGmailToken(req.session.userId!);
      await storage.deleteUserInboxTasks(req.session.userId!);
      res.json({ disconnected: true });
    } catch (err) {
      console.error("Gmail disconnect error:", err);
      res.status(500).json({ error: "Failed to disconnect Gmail" });
    }
  });

  // Connection status — any authenticated user can check (display the badge)
  app.get("/api/inbox/status", requireAuth, async (req, res) => {
    try {
      const connected = await isUserGmailConnected(req.session.userId!);
      const email = connected ? await getUserGmailEmail(req.session.userId!) : null;
      res.json({ connected, email });
    } catch {
      res.json({ connected: false, email: null });
    }
  });

  // Last auto-sync timestamp — any authenticated user can read this
  app.get("/api/inbox/last-sync", async (req, res) => {
    try {
      const t = await getLastInboxSyncTime();
      res.json({ lastSyncedAt: t ? t.toISOString() : null });
    } catch {
      res.json({ lastSyncedAt: null });
    }
  });

  // Return cached inbox tasks for the requesting user
  app.get("/api/inbox/tasks", async (req, res) => {
    try {
      const tasks = await storage.getInboxTasks(req.session.userId!);
      res.json(tasks);
    } catch (error) {
      console.error("Get inbox tasks error:", error);
      res.status(500).json({ error: "Failed to get inbox tasks" });
    }
  });

  // GET /api/inbox/messages — fetches the user's live last-50 inbox emails
  // using their personal Gmail token, upserts into cache, returns task list.
  app.get("/api/inbox/messages", requireAuth, async (req, res) => {
    const userId = req.session.userId!;
    try {
      const messages = await fetchUserGmailInbox(userId, 50);
      await Promise.all(
        messages.map((m) =>
          storage.upsertInboxTask({
            userId,
            emailId: m.id,
            subject: m.subject,
            sender: m.sender,
            senderEmail: m.senderEmail ?? null,
            snippet: m.snippet ?? null,
            receivedAt: m.receivedAt,
            isRead: m.isRead,
            isDone: false,
          })
        )
      );
      const tasks = await storage.getInboxTasks(userId);
      res.json(tasks);
    } catch (error: any) {
      const msg = error?.message ?? "";
      if (msg.includes("not connected") || msg.includes("expired")) {
        try {
          const cached = await storage.getInboxTasks(userId);
          return res.json(cached);
        } catch {
          return res.status(503).json({ error: "Gmail not connected", code: "NOT_CONNECTED" });
        }
      }
      console.error("inbox/messages error:", error);
      res.status(500).json({ error: "Failed to fetch inbox messages" });
    }
  });

  // POST /api/inbox/sync — syncs the user's Gmail inbox into their cache
  app.post("/api/inbox/sync", requireAuth, async (req, res) => {
    const userId = req.session.userId!;
    try {
      const messages = await fetchUserGmailInbox(userId, 50);
      await Promise.all(
        messages.map((m) =>
          storage.upsertInboxTask({
            userId,
            emailId: m.id,
            subject: m.subject,
            sender: m.sender,
            senderEmail: m.senderEmail ?? null,
            snippet: m.snippet ?? null,
            receivedAt: m.receivedAt,
            isRead: m.isRead,
            isDone: false,
          })
        )
      );
      const tasks = await storage.getInboxTasks(userId);
      res.json(tasks);
    } catch (error: any) {
      const msg = error?.message ?? "Failed to sync Gmail";
      if (msg.includes("not connected")) {
        return res.status(503).json({ error: "Gmail not connected", code: "NOT_CONNECTED" });
      }
      if (msg.includes("expired")) {
        return res.status(401).json({ error: msg, code: "TOKEN_EXPIRED" });
      }
      console.error("Gmail sync error:", error);
      res.status(500).json({ error: msg });
    }
  });

  // POST /api/inbox/sync/all — admin-only: run the full inbox sync immediately for all connected users
  app.post("/api/inbox/sync/all", requireAdmin, async (req, res) => {
    try {
      await syncInboxForConnectedUsers();
      const lastSync = await getLastInboxSyncTime();
      res.json({ ok: true, lastInboxSync: lastSync });
    } catch (error: any) {
      console.error("Admin inbox sync error:", error);
      res.status(500).json({ error: error?.message ?? "Sync failed" });
    }
  });

  // Toggle done — scoped to requesting user's own tasks (any authenticated user)
  app.patch("/api/inbox/tasks/:emailId/done", async (req, res) => {
    try {
      const { isDone } = req.body;
      if (typeof isDone !== "boolean") {
        return res.status(400).json({ error: "isDone (boolean) is required" });
      }
      const task = await storage.markInboxTaskDone(req.session.userId!, req.params.emailId, isDone);
      if (!task) return res.status(404).json({ error: "Task not found" });
      res.json(task);
    } catch (error) {
      console.error("Toggle inbox task error:", error);
      res.status(500).json({ error: "Failed to update task" });
    }
  });

  // Dismiss — permanently removes task from list for this user
  app.patch("/api/inbox/tasks/:emailId/dismiss", async (req, res) => {
    try {
      const task = await storage.dismissInboxTask(req.session.userId!, req.params.emailId);
      if (!task) return res.status(404).json({ error: "Task not found" });
      res.json(task);
    } catch (error) {
      console.error("Dismiss inbox task error:", error);
      res.status(500).json({ error: "Failed to dismiss task" });
    }
  });

  // Snooze — hides task until a given date (or tomorrow by default)
  app.patch("/api/inbox/tasks/:emailId/snooze", async (req, res) => {
    try {
      let snoozeUntil: Date;
      if (req.body?.until) {
        snoozeUntil = new Date(req.body.until);
        if (isNaN(snoozeUntil.getTime())) {
          return res.status(400).json({ error: "Invalid 'until' date" });
        }
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        if (snoozeUntil <= startOfToday) {
          return res.status(400).json({ error: "'until' date must be in the future" });
        }
      } else {
        snoozeUntil = new Date();
        snoozeUntil.setDate(snoozeUntil.getDate() + 1);
        snoozeUntil.setHours(0, 0, 0, 0);
      }
      const task = await storage.snoozeInboxTask(req.session.userId!, req.params.emailId, snoozeUntil);
      if (!task) return res.status(404).json({ error: "Task not found" });
      res.json(task);
    } catch (error) {
      console.error("Snooze inbox task error:", error);
      res.status(500).json({ error: "Failed to snooze task" });
    }
  });

  // Hidden inbox tasks — dismissed or currently snoozed
  app.get("/api/inbox/tasks/hidden", async (req, res) => {
    try {
      const tasks = await storage.getHiddenInboxTasks(req.session.userId!);
      res.json(tasks);
    } catch (error) {
      console.error("Get hidden inbox tasks error:", error);
      res.status(500).json({ error: "Failed to get hidden tasks" });
    }
  });

  // Restore — clears dismissed=true and/or snoozedUntil for this user's task
  app.patch("/api/inbox/tasks/:emailId/restore", async (req, res) => {
    try {
      const task = await storage.restoreInboxTask(req.session.userId!, req.params.emailId);
      if (!task) return res.status(404).json({ error: "Task not found" });
      res.json(task);
    } catch (error) {
      console.error("Restore inbox task error:", error);
      res.status(500).json({ error: "Failed to restore task" });
    }
  });

  app.delete("/api/inbox/tasks/bulk", requireAuth, async (req, res) => {
    try {
      const parsed = z.object({ emailIds: z.array(z.string()).min(1) }).safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      await storage.deleteManyInboxTasks(req.session.userId!, parsed.data.emailIds);
      res.status(204).end();
    } catch (error) {
      console.error("Bulk delete inbox tasks error:", error);
      res.status(500).json({ error: "Failed to delete tasks" });
    }
  });

  app.delete("/api/inbox/tasks/dismissed", requireAuth, async (req, res) => {
    try {
      await storage.deleteAllDismissedInboxTasks(req.session.userId!);
      res.status(204).end();
    } catch (error) {
      console.error("Delete all dismissed inbox tasks error:", error);
      res.status(500).json({ error: "Failed to delete dismissed tasks" });
    }
  });

  app.delete("/api/inbox/tasks/:emailId", requireAuth, async (req, res) => {
    try {
      await storage.deleteInboxTask(req.session.userId!, req.params.emailId);
      res.status(204).end();
    } catch (error) {
      console.error("Delete inbox task error:", error);
      res.status(500).json({ error: "Failed to delete task" });
    }
  });

  // ── SMS config (authenticated — returns phone number for display) ────────
  app.get("/api/sms/config", async (_req, res) => {
    res.json({ phoneNumber: process.env.TWILIO_PHONE_NUMBER ?? null });
  });

  // ── Plaid routes ─────────────────────────────────────────────────────────
  app.get("/api/plaid/status", (req, res) => {
    res.json({ configured: isPlaidConfigured() });
  });

  // Create a Plaid Link token
  app.post("/api/plaid/link-token", async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.status(503).json({ error: "Plaid is not configured. Add PLAID_CLIENT_ID and PLAID_SECRET secrets." });
      }
      const userId = req.session.userId!;
      const linkToken = await createLinkToken(userId);
      res.json({ link_token: linkToken });
    } catch (error: any) {
      console.error("Plaid link-token error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to create Plaid link token" });
    }
  });

  // Exchange public token for access token and save bank account
  app.post("/api/plaid/exchange-token", async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.status(503).json({ error: "Plaid is not configured." });
      }
      const { publicToken, entityType = "business", entityId } = req.body;
      if (!publicToken) return res.status(400).json({ error: "publicToken is required" });

      const userId = req.session.userId!;
      const { accessToken, itemId } = await exchangePublicToken(publicToken);
      const accountInfo = await getAccountInfo(accessToken);

      // Replace any existing account for this entity
      const existing = await storage.getBankAccountByEntity(userId, entityType, entityId || undefined);
      if (existing) {
        await storage.deleteBankAccount(existing.id);
      }

      const bankAccount = await storage.createBankAccount({
        userId,
        entityType,
        entityId: entityId || null,
        plaidItemId: itemId,
        plaidAccessToken: accessToken,
        plaidAccountId: accountInfo.accountId,
        institutionName: accountInfo.institutionName,
        accountName: accountInfo.accountName,
        accountMask: accountInfo.accountMask,
        accountType: accountInfo.accountType,
        routingNumber: accountInfo.routingNumber,
      });

      // Return safe metadata only — never expose access token or full routing number
      res.json({
        id: bankAccount.id,
        institutionName: bankAccount.institutionName,
        accountName: bankAccount.accountName,
        accountMask: bankAccount.accountMask,
        accountType: bankAccount.accountType,
        routingNumberMask: bankAccount.routingNumber ? `••••${bankAccount.routingNumber.slice(-4)}` : null,
      });
    } catch (error: any) {
      console.error("Plaid exchange-token error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to connect bank account" });
    }
  });

  // Get connected bank account metadata for an entity
  app.get("/api/plaid/bank-account", async (req, res) => {
    try {
      const userId = req.session.userId!;
      const entityType = (req.query.entityType as string) || "business";
      const entityId = req.query.entityId as string | undefined;

      const account = await storage.getBankAccountByEntity(userId, entityType, entityId);
      if (!account) return res.json(null);

      res.json({
        id: account.id,
        institutionName: account.institutionName,
        accountName: account.accountName,
        accountMask: account.accountMask,
        accountType: account.accountType,
        routingNumberMask: account.routingNumber ? `••••${account.routingNumber.slice(-4)}` : null,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to get bank account" });
    }
  });

  // Disconnect a bank account
  app.delete("/api/plaid/bank-accounts/:id", async (req, res) => {
    try {
      const userId = req.session.userId!;
      const account = await storage.getBankAccountById(req.params.id);
      if (!account) return res.status(404).json({ error: "Not found" });
      if (account.userId !== userId) return res.status(403).json({ error: "Forbidden" });
      await storage.deleteBankAccount(req.params.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to disconnect bank account" });
    }
  });

  // Send a direct deposit setup link to an employee via email
  app.post("/api/employees/:id/send-deposit-link", async (req, res) => {
    try {
      const employee = await storage.getEmployee(req.params.id);
      if (!employee) return res.status(404).json({ error: "Employee not found" });
      if (!employee.email) return res.status(400).json({ error: "Employee has no email address on file" });

      // If there is already a pending (non-expired) token and the caller has not
      // explicitly acknowledged that it will be invalidated, return a warning so
      // the UI can show a confirmation dialog before proceeding.
      const existingToken = (employee as any).directDepositToken;
      const existingExpiry = (employee as any).directDepositTokenExpiry;
      const hasPendingToken =
        existingToken &&
        existingExpiry &&
        new Date(existingExpiry) > new Date();

      if (hasPendingToken && !req.body?.force) {
        return res.status(409).json({
          hasPendingToken: true,
          email: employee.email,
          error: "A setup link has already been sent to this employee.",
        });
      }

      const token = crypto.randomUUID();
      const expiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
      const userId = req.session.userId!;
      await storage.setEmployeeDirectDepositToken(employee.id, token, expiry, userId);

      const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0].trim() ?? req.protocol;
      const host = (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0].trim() ?? req.headers.host ?? "localhost:5000";
      const appBase = process.env.APP_URL?.replace(/\/$/, "") ?? `${proto}://${host}`;
      const setupLink = `${appBase}/employee-bank-setup?token=${token}`;

      const settingsResult = await db.execute(sql`SELECT company_name FROM settings LIMIT 1`);
      const settingsRow = (settingsResult as any).rows?.[0] ?? null;
      const companyName: string = settingsRow?.company_name ?? "Your Company";

      const sent = await sendDirectDepositEmail(employee.email, employee.name, setupLink, companyName, {
        apiKey: process.env.RESEND_API_KEY,
        provider: "resend",
      });
      if (!sent.success) {
        return res.status(502).json({ error: "The setup email couldn't be sent. Check the email settings and try again." });
      }

      res.json({ success: true, message: `Setup link sent to ${employee.email}` });
    } catch (error: any) {
      console.error("Send deposit link error:", error);
      res.status(500).json({ error: "Failed to send setup link" });
    }
  });

  // Get all employee bank accounts (for manager payroll view)
  app.get("/api/plaid/employee-bank-accounts", async (req, res) => {
    try {
      const userId = req.session.userId!;
      const accounts = await storage.getEmployeeBankAccounts(userId);
      res.json(accounts.map(a => ({
        id: a.id,
        entityId: a.entityId,
        institutionName: a.institutionName,
        accountName: a.accountName,
        accountMask: a.accountMask,
        accountType: a.accountType,
      })));
    } catch (error) {
      res.status(500).json({ error: "Failed to get employee bank accounts" });
    }
  });

  // Get balance for the business bank account
  app.get("/api/plaid/balance", async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.status(503).json({ error: "Plaid is not configured." });
      }
      const userId = req.session.userId!;
      const account = await storage.getBusinessBankAccount(userId);
      if (!account) return res.json({ connected: false });

      const balance = await getBalance(account.plaidAccessToken);
      res.json({ connected: true, ...balance, institutionName: account.institutionName, accountMask: account.accountMask });
    } catch (error: any) {
      console.error("Plaid balance error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to fetch balance" });
    }
  });

  // Return persisted transactions for reconciliation (sync separately)
  app.get("/api/plaid/transactions", requireAuth, async (req, res) => {
    try {
      if (!isPlaidConfigured()) {
        return res.json({ connected: false, transactions: [], lastSynced: null });
      }
      const userId = req.session.userId!;
      const account = await storage.getBusinessBankAccount(userId);
      if (!account) return res.json({ connected: false, transactions: [], lastSynced: null });

      const rows = await db
        .select({
          id: plaidTransactions.id,
          plaidTransactionId: plaidTransactions.plaidTransactionId,
          date: plaidTransactions.date,
          amount: plaidTransactions.amount,
          name: plaidTransactions.name,
          merchantName: plaidTransactions.merchantName,
          pending: plaidTransactions.pending,
          matchedPaymentId: plaidTransactions.matchedPaymentId,
          syncedAt: plaidTransactions.syncedAt,
          matchedInvoiceNumber: invoices.invoiceNumber,
          matchedClientName: clients.name,
        })
        .from(plaidTransactions)
        .leftJoin(payments, eq(payments.id, plaidTransactions.matchedPaymentId))
        .leftJoin(invoices, eq(invoices.id, payments.invoiceId))
        .leftJoin(clients, eq(clients.id, invoices.clientId))
        .where(eq(plaidTransactions.userId, userId))
        .orderBy(desc(plaidTransactions.date))
        .limit(50);

      const lastSynced = rows.length > 0 ? rows[0].syncedAt : null;
      res.json({ connected: true, transactions: rows, lastSynced });
    } catch (error: any) {
      console.error("Plaid transactions error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  });

  // Fetch fresh transactions from Plaid and persist + auto-match against invoice payments
  app.post("/api/plaid/sync-transactions", requireAuth, async (req, res) => {
    try {
      if (!isPlaidConfigured()) return res.status(400).json({ error: "Plaid not configured" });
      const userId = req.session.userId!;
      const result = await syncPlaidTransactionsForUser(userId);
      if (!result.ok && result.error === "No bank account connected") {
        return res.status(400).json({ error: result.error });
      }
      res.json(result);
    } catch (error: any) {
      console.error("Plaid sync error:", error?.response?.data || error);
      res.status(500).json({ error: "Failed to sync transactions" });
    }
  });

  // Return all invoice payments enriched with invoice number + client name (for manual match dialog)
  app.get("/api/plaid/searchable-payments", requireAuth, requireAdmin, async (req, res) => {
    try {
      const rows = await db
        .select({
          id: payments.id,
          amount: payments.amount,
          paymentDate: payments.paymentDate,
          paymentMethod: payments.paymentMethod,
          referenceNumber: payments.referenceNumber,
          invoiceId: payments.invoiceId,
          invoiceNumber: invoices.invoiceNumber,
          clientName: clients.name,
        })
        .from(payments)
        .leftJoin(invoices, eq(invoices.id, payments.invoiceId))
        .leftJoin(clients, eq(clients.id, invoices.clientId))
        .orderBy(desc(payments.paymentDate))
        .limit(200);
      res.json(rows);
    } catch (error) {
      console.error("Searchable payments error:", error);
      res.status(500).json({ error: "Failed to fetch payments" });
    }
  });

  // Manually link a bank transaction to an invoice payment
  app.patch("/api/plaid/transactions/:txId/match", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { txId } = req.params;
      const { paymentId } = req.body;
      if (!paymentId || typeof paymentId !== "string") {
        return res.status(400).json({ error: "paymentId is required" });
      }
      // Verify the payment exists
      const [payment] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
      if (!payment) return res.status(404).json({ error: "Payment not found" });
      // Verify the transaction belongs to this user
      const userId = req.session.userId!;
      const [tx] = await db.select().from(plaidTransactions).where(eq(plaidTransactions.id, txId)).limit(1);
      if (!tx || tx.userId !== userId) return res.status(404).json({ error: "Transaction not found" });

      await storage.matchPlaidTransactionById(txId, paymentId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Manual match error:", error);
      res.status(500).json({ error: "Failed to match transaction" });
    }
  });

  // Unlink a manually or auto-matched bank transaction
  app.delete("/api/plaid/transactions/:txId/match", requireAuth, requireAdmin, async (req, res) => {
    try {
      const { txId } = req.params;
      const userId = req.session.userId!;
      const [tx] = await db.select().from(plaidTransactions).where(eq(plaidTransactions.id, txId)).limit(1);
      if (!tx || tx.userId !== userId) return res.status(404).json({ error: "Transaction not found" });

      await storage.clearPlaidTransactionMatch(txId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Unlink match error:", error);
      res.status(500).json({ error: "Failed to unlink match" });
    }
  });

  // Settings
  // Invoice assistant: one chat turn, streamed back as server-sent events.
  // The browser keeps the conversation; the server adds the live invoice and
  // the company context, and never writes to the invoice itself.
  app.get("/api/invoices/assistant/status", requireAuth, (_req, res) => {
    const available = invoiceAssistantConfigured();
    res.json({ available, missing: available ? [] : claudeCredentialsMissing() });
  });

  app.post("/api/invoices/assistant", requireAuth, async (req, res) => {
    if (!invoiceAssistantConfigured()) {
      return res.status(503).json({ error: "The invoice assistant isn't set up on this server yet." });
    }
    const parsed = invoiceAssistantRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    const last = parsed.data.messages[parsed.data.messages.length - 1];
    if (!last || last.role !== "user") {
      return res.status(400).json({ error: "The conversation must end with your message" });
    }

    const settings = await storage.getSettings();
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    const events = startEventStream(res);
    try {
      await runAssistantTurn({ history: parsed.data.messages, invoice: parsed.data.invoice, settings }, events.send, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error("Invoice assistant error:", error);
        events.send({ type: "error", message: assistantErrorMessage(error) });
      }
    } finally {
      events.end();
    }
  });

  // Proofread invoice wording before it is saved or sent. 503 when no key is
  // configured so the builder can fall back to its mechanical tidy-up.
  app.post("/api/invoices/proofread", requireAuth, async (req, res) => {
    if (!invoiceAssistantConfigured()) {
      return res.status(503).json({ error: "The proofreader isn't set up on this server yet." });
    }
    const parsed = proofreadRequestSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error);
    try {
      const settings = await storage.getSettings();
      const issues = await proofreadFields(parsed.data.fields, parsed.data.ignore, settings);
      res.json({ issues });
    } catch (error) {
      console.error("Invoice proofread error:", error);
      res.status(502).json({ error: proofreadErrorMessage(error) });
    }
  });

  app.get("/api/settings", async (req, res) => {
    try {
      let settings = await storage.getSettings();
      if (!settings) {
        settings = await storage.updateSettings({
          invoicePrefix: "INV",
          taxRate: "0",
          invoiceTerms: "Payment is due within 30 days. Late payments may incur additional fees.",
          reminderIntervals: [7, 14, 30],
        });
      }
      const nextInboxSync = await getNextInboxSyncTime();
      const lastInboxSync = await getLastInboxSyncTime();
      const nextInvoiceNumber = await storage.peekNextInvoiceNumber();
      res.json({ ...settings, nextInboxSync, lastInboxSync, nextInvoiceNumber });
    } catch (error) {
      console.error("Get settings error:", error);
      res.status(500).json({ error: "Failed to get settings" });
    }
  });

  app.patch("/api/settings", requireAuth, requireAdmin, async (req, res) => {
    try {
      // Saves can be partial (e.g. reminder settings), but a required company
      // field that is sent must not be blank or invalid.
      const invalid = REQUIRED_COMPANY_FIELDS.filter(
        (field) => req.body && field in req.body && !isCompanyFieldFilled(field, req.body[field]),
      );
      if (invalid.length > 0) {
        return res.status(400).json({
          error: `${invalid.map((field) => COMPANY_FIELD_LABELS[field]).join(", ")} ${invalid.length === 1 ? "is" : "are"} required`,
          fields: invalid,
        });
      }
      const parsed = insertSettingsSchema.partial().safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      // A prefix that was never hand-chosen follows the company name's initials.
      if (typeof parsed.data.companyName === "string") {
        const current = await storage.getSettings();
        if (isDerivedInvoicePrefix(parsed.data.invoicePrefix ?? current?.invoicePrefix, current?.companyName)) {
          parsed.data.invoicePrefix = invoicePrefixFromCompanyName(parsed.data.companyName);
        }
      }
      const settings = await storage.updateSettings(parsed.data);
      res.json(settings);
    } catch (error) {
      console.error("Update settings error:", error);
      res.status(500).json({ error: "Failed to update settings" });
    }
  });

  // POST /api/admin/seed — admin-only: wipe and reseed demo data
  app.post("/api/admin/seed", requireAuth, requireAdmin, async (_req, res) => {
    try {
      await seedDemoData({ force: true });
      res.json({ ok: true, message: "Demo data seeded successfully" });
    } catch (error) {
      console.error("Seed error:", error);
      res.status(500).json({ error: "Failed to seed demo data" });
    }
  });

  registerGustoRoutes(app, requireAdmin);

  return httpServer;
}
