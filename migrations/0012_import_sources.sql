CREATE TABLE "import_sources" (
	"organization_id" uuid NOT NULL,
	"upload_id" uuid NOT NULL,
	"uploader_user_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"transfer_expires_at" timestamp (3) with time zone NOT NULL,
	"status" text NOT NULL,
	"cleanup_after" timestamp (3) with time zone NOT NULL,
	"key_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"auth_tag" "bytea" NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_sources_pkey" PRIMARY KEY("organization_id","upload_id"),
	CONSTRAINT "import_sources_status_check" CHECK ("import_sources"."status" in ('pending', 'deleted')),
	CONSTRAINT "import_sources_declaration_check" CHECK ("import_sources"."content_type" in ('application/json', 'text/csv') and "import_sources"."size_bytes" between 1 and 20971520 and length("import_sources"."file_name") between 1 and 1024),
	CONSTRAINT "import_sources_transfer_check" CHECK ("import_sources"."transfer_expires_at" <= "import_sources"."expires_at"),
	CONSTRAINT "import_sources_sealed_check" CHECK (octet_length("import_sources"."nonce") = 12 and octet_length("import_sources"."auth_tag") = 16)
);
--> statement-breakpoint
ALTER TABLE "import_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "import_sources" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "import_sources_cleanup_idx" ON "import_sources" USING btree ("cleanup_after","organization_id","upload_id");--> statement-breakpoint
CREATE POLICY "import_sources_organization_isolation" ON "import_sources" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');