CREATE TABLE "import_source_organization_fences" (
	"organization_id" uuid NOT NULL,
	"fenced_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"erase_after" timestamp (3) with time zone NOT NULL,
	"erased_at" timestamp (3) with time zone,
	"leased_until" timestamp (3) with time zone,
	CONSTRAINT "import_source_organization_fences_pkey" PRIMARY KEY("organization_id")
);
--> statement-breakpoint
ALTER TABLE "import_source_organization_fences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "import_source_organization_fences" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "import_sources" (
	"organization_id" uuid NOT NULL,
	"upload_id" uuid NOT NULL,
	"status" text NOT NULL,
	"uploader_user_id" uuid,
	"file_name" text,
	"content_type" text,
	"size_bytes" integer,
	"expires_at" timestamp (3) with time zone,
	"transfer_expires_at" timestamp (3) with time zone,
	"key_id" text,
	"nonce" "bytea",
	"ciphertext" "bytea",
	"auth_tag" "bytea",
	"stored_etag" text,
	"promotion_token" uuid,
	"promotion_started_at" timestamp (3) with time zone,
	"cleanup_after" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_sources_pkey" PRIMARY KEY("organization_id","upload_id"),
	CONSTRAINT "import_sources_status_check" CHECK ("import_sources"."status" in ('pending', 'stored', 'deleted')),
	CONSTRAINT "import_sources_declaration_check" CHECK (num_nonnulls("import_sources"."uploader_user_id", "import_sources"."file_name", "import_sources"."content_type", "import_sources"."size_bytes", "import_sources"."expires_at", "import_sources"."transfer_expires_at", "import_sources"."key_id", "import_sources"."nonce", "import_sources"."ciphertext", "import_sources"."auth_tag") in (0, 10) and ("import_sources"."status" = 'deleted' or "import_sources"."uploader_user_id" is not null)),
	CONSTRAINT "import_sources_file_check" CHECK ("import_sources"."content_type" in ('application/json', 'text/csv') and "import_sources"."size_bytes" between 1 and 20971520 and length("import_sources"."file_name") between 1 and 1024 and "import_sources"."transfer_expires_at" <= "import_sources"."expires_at"),
	CONSTRAINT "import_sources_sealed_check" CHECK (octet_length("import_sources"."nonce") = 12 and octet_length("import_sources"."auth_tag") = 16),
	CONSTRAINT "import_sources_promotion_check" CHECK (("import_sources"."promotion_token" is null) = ("import_sources"."promotion_started_at" is null)),
	CONSTRAINT "import_sources_stored_check" CHECK (("import_sources"."status" <> 'stored' or "import_sources"."stored_etag" is not null) and ("import_sources"."stored_etag" is null or "import_sources"."uploader_user_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "import_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "import_sources" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "import_source_organization_fences_due_idx" ON "import_source_organization_fences" USING btree (coalesce("leased_until", "erase_after"),"organization_id") WHERE "import_source_organization_fences"."erased_at" is null;--> statement-breakpoint
CREATE INDEX "import_sources_cleanup_idx" ON "import_sources" USING btree ("cleanup_after","organization_id","upload_id");--> statement-breakpoint
CREATE INDEX "import_sources_promotion_idx" ON "import_sources" USING btree ("organization_id","promotion_started_at") WHERE "import_sources"."promotion_started_at" is not null;--> statement-breakpoint
CREATE POLICY "import_source_organization_fences_organization_isolation" ON "import_source_organization_fences" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');--> statement-breakpoint
CREATE POLICY "import_sources_organization_isolation" ON "import_sources" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');