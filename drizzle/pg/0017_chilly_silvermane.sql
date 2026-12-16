CREATE TABLE "google_contact_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"google_sub" text NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"refresh_token_encrypted" text NOT NULL,
	"access_token_encrypted" text,
	"access_token_expires_at_ms" bigint,
	"scope" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"sync_interval_minutes" bigint DEFAULT 60 NOT NULL,
	"contacts_last_sync_at_ms" bigint,
	"contacts_last_sync_status" text DEFAULT 'idle' NOT NULL,
	"contacts_last_error" text,
	"contacts_consecutive_failures" bigint DEFAULT 0 NOT NULL,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL,
	"deleted_at_ms" bigint
);
--> statement-breakpoint
CREATE TABLE "google_contact_birthdays" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"google_account_id" text NOT NULL,
	"resource_name" text NOT NULL,
	"display_name" text NOT NULL,
	"birth_year" bigint,
	"birth_month" bigint NOT NULL,
	"birth_day" bigint NOT NULL,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "google_contact_accounts" ADD CONSTRAINT "google_contact_accounts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_contact_birthdays" ADD CONSTRAINT "google_contact_birthdays_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_contact_birthdays" ADD CONSTRAINT "google_contact_birthdays_google_account_id_google_contact_accounts_id_fk" FOREIGN KEY ("google_account_id") REFERENCES "public"."google_contact_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_contact_accounts_user_idx" ON "google_contact_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_contact_birthdays_account_resource_idx" ON "google_contact_birthdays" USING btree ("google_account_id","resource_name");--> statement-breakpoint
CREATE INDEX "google_contact_birthdays_user_idx" ON "google_contact_birthdays" USING btree ("user_id");