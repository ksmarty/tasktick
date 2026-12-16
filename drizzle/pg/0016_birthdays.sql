CREATE TABLE "birthdays" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"addressbook_href" text NOT NULL,
	"href" text NOT NULL,
	"uid" text,
	"display_name" text NOT NULL,
	"birth_year" bigint,
	"birth_month" bigint NOT NULL,
	"birth_day" bigint NOT NULL,
	"created_at_ms" bigint NOT NULL,
	"updated_at_ms" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "caldav_accounts" ADD COLUMN "contacts_last_sync_at_ms" bigint;--> statement-breakpoint
ALTER TABLE "caldav_accounts" ADD COLUMN "contacts_last_sync_status" text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE "caldav_accounts" ADD COLUMN "contacts_last_error" text;--> statement-breakpoint
ALTER TABLE "caldav_accounts" ADD COLUMN "contacts_consecutive_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "birthdays" ADD CONSTRAINT "birthdays_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "birthdays" ADD CONSTRAINT "birthdays_account_id_caldav_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."caldav_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "birthdays_account_href_idx" ON "birthdays" USING btree ("account_id","href");--> statement-breakpoint
CREATE INDEX "birthdays_user_idx" ON "birthdays" USING btree ("user_id");