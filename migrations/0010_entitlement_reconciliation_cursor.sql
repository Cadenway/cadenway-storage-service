CREATE TABLE "storage_entitlement_reconciliation_cursors" (
	"scope" text PRIMARY KEY NOT NULL,
	"after_organization_id" uuid,
	"retries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_id" uuid,
	"leased_until" timestamp (3) with time zone,
	CONSTRAINT "storage_entitlement_reconciliation_scope_check" CHECK ("storage_entitlement_reconciliation_cursors"."scope" = 'billing'),
	CONSTRAINT "storage_entitlement_reconciliation_retries_check" CHECK (jsonb_typeof("storage_entitlement_reconciliation_cursors"."retries") = 'array' and jsonb_array_length("storage_entitlement_reconciliation_cursors"."retries") <= 100),
	CONSTRAINT "storage_entitlement_reconciliation_lease_check" CHECK (("storage_entitlement_reconciliation_cursors"."lease_id" is null) = ("storage_entitlement_reconciliation_cursors"."leased_until" is null))
);
--> statement-breakpoint
ALTER TABLE "storage_entitlement_reconciliation_cursors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "storage_entitlement_reconciliation_cursors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "storage_entitlement_reconciliation_system_access" ON "storage_entitlement_reconciliation_cursors" AS PERMISSIVE FOR ALL TO public USING (current_setting('app.system_access', true) = 'on') WITH CHECK (current_setting('app.system_access', true) = 'on');