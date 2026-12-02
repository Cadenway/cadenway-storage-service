CREATE TABLE "attachment_organization_tombstones" (
	"organization_id" uuid NOT NULL,
	"fenced_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attachment_organization_tombstones_pkey" PRIMARY KEY("organization_id")
);
--> statement-breakpoint
ALTER TABLE "attachment_organization_tombstones" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attachment_organization_tombstones" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_deletion_cursors" (
	"scope" text PRIMARY KEY NOT NULL,
	"cursor" text,
	"full_scan_started_at" timestamp (3) with time zone,
	"last_full_scan_at" timestamp (3) with time zone,
	"retries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_id" uuid,
	"leased_until" timestamp (3) with time zone,
	CONSTRAINT "organization_deletion_cursors_scope_check" CHECK ("organization_deletion_cursors"."scope" = 'recovery'),
	CONSTRAINT "organization_deletion_cursors_retries_check" CHECK (jsonb_typeof("organization_deletion_cursors"."retries") = 'array' and jsonb_array_length("organization_deletion_cursors"."retries") <= 100),
	CONSTRAINT "organization_deletion_cursors_cursor_check" CHECK ("organization_deletion_cursors"."cursor" is null or length("organization_deletion_cursors"."cursor") between 1 and 1024),
	CONSTRAINT "organization_deletion_cursors_lease_check" CHECK (("organization_deletion_cursors"."lease_id" is null) = ("organization_deletion_cursors"."leased_until" is null))
);
--> statement-breakpoint
ALTER TABLE "organization_deletion_cursors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_deletion_cursors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organization_deletions" (
	"organization_id" uuid NOT NULL,
	"status" text NOT NULL,
	"deletion_sequence" bigint NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	"erase_after" timestamp (3) with time zone,
	"erasure_phase" text,
	"erased_at" timestamp (3) with time zone,
	"lease_id" uuid,
	"leased_until" timestamp (3) with time zone,
	CONSTRAINT "organization_deletions_pkey" PRIMARY KEY("organization_id"),
	CONSTRAINT "organization_deletions_status_check" CHECK ("organization_deletions"."status" in ('scheduled', 'cancelled', 'deleted')),
	CONSTRAINT "organization_deletions_sequence_check" CHECK ("organization_deletions"."deletion_sequence" between 0 and 9007199254740991 and ("organization_deletions"."deletion_sequence" > 0 or "organization_deletions"."status" = 'deleted')),
	CONSTRAINT "organization_deletions_tombstone_check" CHECK (("organization_deletions"."status" = 'deleted') = ("organization_deletions"."deleted_at" is not null and "organization_deletions"."erase_after" is not null and "organization_deletions"."erasure_phase" is not null)),
	CONSTRAINT "organization_deletions_phase_check" CHECK ("organization_deletions"."erasure_phase" in ('attachment-objects', 'intake-objects', 'logos', 'attachment-records', 'done') and ("organization_deletions"."erasure_phase" = 'done') = ("organization_deletions"."erased_at" is not null)),
	CONSTRAINT "organization_deletions_lease_check" CHECK ("organization_deletions"."lease_id" is null or "organization_deletions"."leased_until" is not null)
);
--> statement-breakpoint
ALTER TABLE "organization_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization_deletions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "organization_deletions_due_idx" ON "organization_deletions" USING btree (coalesce("leased_until", "erase_after"),"organization_id") WHERE "organization_deletions"."status" = 'deleted' and "organization_deletions"."erased_at" is null;--> statement-breakpoint
CREATE POLICY "attachment_organization_tombstones_organization_isolation" ON "attachment_organization_tombstones" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');--> statement-breakpoint
CREATE POLICY "organization_deletion_cursors_system_access" ON "organization_deletion_cursors" AS PERMISSIVE FOR ALL TO public USING (current_setting('app.system_access', true) = 'on') WITH CHECK (current_setting('app.system_access', true) = 'on');--> statement-breakpoint
CREATE POLICY "organization_deletions_organization_isolation" ON "organization_deletions" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');