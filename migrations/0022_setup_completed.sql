ALTER TABLE "settings" ADD COLUMN "setup_completed_at" timestamp;--> statement-breakpoint
-- Businesses already using JobsOxo (company details saved and a client on
-- file) count as set up, so the new first-run lock never shows for them.
UPDATE "settings" SET "setup_completed_at" = now()
WHERE "setup_completed_at" IS NULL
  AND nullif(trim("company_name"), '') IS NOT NULL
  AND nullif(trim("company_email"), '') IS NOT NULL
  AND nullif(trim("company_phone"), '') IS NOT NULL
  AND nullif(trim("company_address"), '') IS NOT NULL
  AND "tax_rate" IS NOT NULL AND "tax_rate" BETWEEN 0 AND 100
  AND nullif(trim("invoice_prefix"), '') IS NOT NULL
  AND nullif(trim("invoice_terms"), '') IS NOT NULL
  AND EXISTS (SELECT 1 FROM "clients");
