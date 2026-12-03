CREATE TABLE "estimates" (
	"id" varchar PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" varchar NOT NULL,
	"version" integer NOT NULL,
	"document" jsonb NOT NULL,
	"total" numeric(10, 2) NOT NULL,
	"sent_at" timestamp,
	"sent_to" jsonb,
	"accepted_at" timestamp,
	"created_by" varchar,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "line_items" ADD COLUMN "kind" text DEFAULT 'priced' NOT NULL;--> statement-breakpoint
ALTER TABLE "line_items" ADD COLUMN "amount_high" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "line_items" ADD COLUMN "sort_order" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimates" ADD CONSTRAINT "estimates_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimates" ADD CONSTRAINT "estimates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "estimates_job_version_idx" ON "estimates" USING btree ("job_id","version");--> statement-breakpoint
-- Existing lines keep the order they were entered in (physical row order is the best record of that).
UPDATE "line_items" AS li SET "sort_order" = ordered.n
FROM (SELECT "id", row_number() OVER (PARTITION BY coalesce("job_id", "invoice_id") ORDER BY ctid) AS n FROM "line_items") AS ordered
WHERE li."id" = ordered."id";
