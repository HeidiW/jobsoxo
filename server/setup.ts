// "Set up your business": the first-run welcome and the dashboard checklist
// for a new account. Each step is derived from what already exists (company
// details, clients, jobs, invoices), so there is nothing to keep in sync; the
// only stored state is whether an admin dismissed the card for the whole team.
// Until the company details are saved and there is a client, the app is
// locked to the welcome screen for everyone ("ready" is false), and
// requireSetup refuses every API call the welcome screen doesn't need. The
// moment both are true, settings.setup_completed_at is stamped and the lock
// never comes back, even if the last client is later deleted.
import type { Express, NextFunction, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { clients as clientsTable, settings as settingsTable } from "@shared/schema";
import { missingCompanyFields } from "@shared/company-setup";

// Once setup is finished it stays finished, so remember it per process and
// skip the database on every later request.
let finished = false;
let testOverride: boolean | null = null;

/** Tests: true skips the lock (most suites start from an empty database), null restores the real check. */
export function overrideSetupGateForTests(ready: boolean | null) {
  testOverride = ready;
  finished = false;
}

/** Whether first-run setup is finished; stamps setup_completed_at the first time it is. */
export async function setupReady(): Promise<boolean> {
  if (testOverride !== null) return testOverride;
  if (finished) return true;
  const settings = await storage.getSettings();
  if (settings?.setupCompletedAt) return (finished = true);
  if (missingCompanyFields(settings).length > 0) return false;
  const [anyClient] = await db.select({ one: sql<number>`1` }).from(clientsTable).limit(1);
  if (!anyClient) return false;
  await db.update(settingsTable).set({ setupCompletedAt: new Date() }).where(sql`${settingsTable.setupCompletedAt} is null`);
  return (finished = true);
}

// What the welcome screen needs before setup is finished: signing in and
// out, its own progress, the company details, adding the first client
// (with address lookup). Everything else waits.
const OPEN_DURING_SETUP: Array<[method: string, path: RegExp]> = [
  ["*", /^\/auth\//],
  ["GET", /^\/setup\/status$/],
  ["GET", /^\/settings$/],
  ["PATCH", /^\/settings$/],
  ["GET", /^\/clients$/],
  ["POST", /^\/clients$/],
  ["GET", /^\/address-(suggestions|details)$/],
];

export function openDuringSetup(method: string, path: string) {
  return OPEN_DURING_SETUP.some(([allowed, pattern]) => (allowed === "*" || allowed === method) && pattern.test(path));
}

/** Mounted on /api after sign-in: refuses everything but the welcome screen's needs until setup is finished. */
export async function requireSetup(req: Request, res: Response, next: NextFunction) {
  try {
    if (openDuringSetup(req.method, req.path) || (await setupReady())) return next();
    res.status(423).json({ error: "Finish setup first: add your company details and first client.", code: "setup_required" });
  } catch (error) {
    next(error);
  }
}

export interface SetupStatus {
  companyDetails: boolean;
  clients: number;
  jobs: number;
  invoices: number;
  dismissed: boolean;
  /** First-run setup finished (company details and a client, once): the rest of the app opens. */
  ready: boolean;
  /** Every step done; the card hides itself without needing a dismissal. */
  complete: boolean;
}

export async function setupStatus(): Promise<SetupStatus> {
  const [settings, clients, jobs, invoices] = await Promise.all([
    storage.getSettings(), storage.getClients(), storage.getJobs(), storage.getInvoices(),
  ]);
  const companyDetails = missingCompanyFields(settings).length === 0;
  const ready = await setupReady();
  const status = {
    companyDetails,
    clients: clients.length,
    jobs: jobs.length,
    invoices: invoices.length,
    dismissed: settings?.setupChecklistDismissed ?? false,
    ready,
  };
  return { ...status, complete: companyDetails && clients.length > 0 && jobs.length > 0 && invoices.length > 0 };
}

export function registerSetupRoutes(app: Express, requireAdmin: (req: Request, res: Response, next: NextFunction) => void) {
  app.get("/api/setup/status", async (_req, res) => {
    try {
      res.json(await setupStatus());
    } catch (error) {
      console.error("Setup status error:", error);
      res.status(500).json({ error: "Failed to load setup status" });
    }
  });

  app.post("/api/setup/dismiss", requireAdmin, async (_req, res) => {
    try {
      await storage.updateSettings({ setupChecklistDismissed: true });
      res.json(await setupStatus());
    } catch (error) {
      console.error("Dismiss setup checklist error:", error);
      res.status(500).json({ error: "Failed to dismiss the checklist" });
    }
  });
}
