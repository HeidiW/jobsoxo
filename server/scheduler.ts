/**
 * Background scheduler for periodic Gmail inbox sync.
 *
 * Runs a daily sync for every user who has connected their own Gmail account
 * (i.e. has a row in the google_tokens table). The sync hour is configurable
 * via the Settings page (persisted in the settings table) or the
 * INBOX_SYNC_HOUR environment variable (0-23). Defaults to 08:00. Every hour
 * here is business time (America/New_York), not the server's clock: Render
 * runs in UTC, where 8:00 would be 3 or 4 AM in New York.
 *
 * lastSyncedAt is persisted in the settings table so it survives restarts.
 */

import { storage } from "./storage";
import { fetchUserGmailInbox } from "./gmail";
import { syncPlaidTransactionsForAllUsers } from "./plaid-sync";
import { reconcileWithStripe } from "./stripe-reconcile";
import { stripeEnabled } from "./stripe-payments";
import { log } from "./logger";
import { BUSINESS_TIME_ZONE } from "./business-time";
import { nextZonedHour } from "@shared/zoned-time";

let schedulerTimer: ReturnType<typeof setTimeout> | null = null;
let plaidSchedulerTimer: ReturnType<typeof setTimeout> | null = null;
let stripeSchedulerTimer: ReturnType<typeof setTimeout> | null = null;

/** Read the persisted last-sync timestamp from the database. */
export async function getLastInboxSyncTime(): Promise<Date | null> {
  try {
    const s = await storage.getSettings();
    return s?.lastInboxSync ?? null;
  } catch {
    return null;
  }
}

export async function syncInboxForConnectedUsers(): Promise<void> {
  const connectedUsers = await storage.getUsersWithGmailTokens();

  if (connectedUsers.length === 0) {
    log("Inbox auto-sync skipped — no users with Gmail connected", "scheduler");
    return;
  }

  let synced = 0;
  let errors = 0;

  for (const user of connectedUsers) {
    try {
      const messages = await fetchUserGmailInbox(user.id, 50);
      await Promise.all(
        messages.map((m) =>
          storage.upsertInboxTask({
            userId: user.id,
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
      synced++;
    } catch (err) {
      log(`Inbox auto-sync error for user ${user.id}: ${err}`, "scheduler");
      errors++;
    }
  }

  const syncTime = new Date();
  await storage.setLastInboxSync(syncTime);

  log(
    `Inbox auto-sync complete — ${connectedUsers.length} users processed, ${synced} synced, ${errors} errors`,
    "scheduler"
  );
}

/** Milliseconds until the business clock next reads `hour`:00. */
function msUntilNextHour(hour: number): number {
  return nextZonedHour(hour, BUSINESS_TIME_ZONE).getTime() - Date.now();
}

/** "8:00 AM" in business time, for the scheduler's log lines. */
function businessTimeLabel(instant: Date): string {
  return instant.toLocaleTimeString("en-US", { timeZone: BUSINESS_TIME_ZONE, hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}

/**
 * Return the next Date at which the inbox sync is scheduled to fire.
 * Reads the configured hour from the database (same logic as the scheduler).
 */
export async function getNextInboxSyncTime(): Promise<Date> {
  return nextZonedHour(await getInboxSyncHour(), BUSINESS_TIME_ZONE);
}

/**
 * Read the configured inbox sync hour from the database.
 * Falls back to the INBOX_SYNC_HOUR env var, then to 8.
 */
export async function getInboxSyncHour(): Promise<number> {
  try {
    const s = await storage.getSettings();
    if (s?.inboxSyncHour != null) {
      return Math.min(23, Math.max(0, s.inboxSyncHour));
    }
  } catch {
    // ignore — fall through to env/default
  }
  return Math.min(
    23,
    Math.max(0, parseInt(process.env.INBOX_SYNC_HOUR ?? "8", 10) || 8)
  );
}

/**
 * Start the daily inbox auto-sync scheduler.
 * Call once at server startup.
 * The sync hour is re-read from the database at each rescheduling cycle,
 * so changes take effect without a server restart.
 */
export function startInboxScheduler(): void {
  const scheduleNext = async () => {
    const syncHour = await getInboxSyncHour();
    const delay = msUntilNextHour(syncHour);
    const nextRun = new Date(Date.now() + delay);
    log(
      `Inbox auto-sync scheduled for ${businessTimeLabel(nextRun)} (in ${Math.round(delay / 60_000)} min)`,
      "scheduler"
    );

    schedulerTimer = setTimeout(async () => {
      log("Inbox auto-sync starting…", "scheduler");
      try {
        await syncInboxForConnectedUsers();
      } catch (err) {
        log(`Inbox auto-sync failed: ${err}`, "scheduler");
      }
      scheduleNext();
    }, delay);
  };

  scheduleNext();
}

export function stopInboxScheduler(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
}

// ── Plaid daily sync ──────────────────────────────────────────────────────────

/**
 * The Plaid sync runs at 3 AM by default (a quiet hour that avoids overlap
 * with the 8 AM inbox sync). The hour is not currently user-configurable but
 * can easily be wired to a settings field if needed.
 */
const PLAID_SYNC_HOUR = parseInt(process.env.PLAID_SYNC_HOUR ?? "3", 10) || 3;

/**
 * Start the daily Plaid transaction auto-sync scheduler.
 * Call once at server startup, alongside startInboxScheduler().
 */
export function startPlaidScheduler(): void {
  const scheduleNext = async () => {
    const delay = msUntilNextHour(PLAID_SYNC_HOUR);
    const nextRun = new Date(Date.now() + delay);
    log(
      `Plaid auto-sync scheduled for ${businessTimeLabel(nextRun)} (in ${Math.round(delay / 60_000)} min)`,
      "scheduler"
    );

    plaidSchedulerTimer = setTimeout(async () => {
      log("Plaid auto-sync starting…", "scheduler");
      try {
        await syncPlaidTransactionsForAllUsers();
      } catch (err) {
        log(`Plaid auto-sync failed: ${err}`, "scheduler");
      }
      scheduleNext();
    }, delay);
  };

  scheduleNext();
}

export function stopPlaidScheduler(): void {
  if (plaidSchedulerTimer) {
    clearTimeout(plaidSchedulerTimer);
    plaidSchedulerTimer = null;
  }
}

// ── Stripe nightly reconcile ─────────────────────────────────────────────────

/**
 * Catches up with Stripe's ledger at 4 AM (STRIPE_RECONCILE_HOUR): applies
 * any Checkout session the webhooks missed and records invoices where what
 * Stripe settled differs from what the app has as paid online.
 */
const STRIPE_RECONCILE_HOUR = parseInt(process.env.STRIPE_RECONCILE_HOUR ?? "4", 10) || 4;

export function startStripeReconcileScheduler(): void {
  if (!stripeEnabled()) {
    log("Stripe reconcile not scheduled — STRIPE_SECRET_KEY is not set", "scheduler");
    return;
  }
  const scheduleNext = () => {
    const delay = msUntilNextHour(STRIPE_RECONCILE_HOUR);
    log(`Stripe reconcile scheduled for ${businessTimeLabel(new Date(Date.now() + delay))} (in ${Math.round(delay / 60_000)} min)`, "scheduler");
    stripeSchedulerTimer = setTimeout(async () => {
      log("Stripe reconcile starting…", "scheduler");
      try {
        const result = await reconcileWithStripe();
        log(`Stripe reconcile: ${result.sessions} sessions, ${result.invoicesChecked} invoices checked, ${result.mismatches} mismatches, ${result.resolved} resolved`, "scheduler");
      } catch (err) {
        log(`Stripe reconcile failed: ${err}`, "scheduler");
      }
      scheduleNext();
    }, delay);
  };
  scheduleNext();
}

export function stopStripeReconcileScheduler(): void {
  if (stripeSchedulerTimer) {
    clearTimeout(stripeSchedulerTimer);
    stripeSchedulerTimer = null;
  }
}
