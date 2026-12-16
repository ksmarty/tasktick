CREATE TABLE `google_contact_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`google_sub` text NOT NULL,
	`email` text NOT NULL,
	`name` text,
	`refresh_token_encrypted` text NOT NULL,
	`access_token_encrypted` text,
	`access_token_expires_at_ms` integer,
	`scope` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`sync_interval_minutes` integer DEFAULT 60 NOT NULL,
	`contacts_last_sync_at_ms` integer,
	`contacts_last_sync_status` text DEFAULT 'idle' NOT NULL,
	`contacts_last_error` text,
	`contacts_consecutive_failures` integer DEFAULT 0 NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`deleted_at_ms` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_contact_accounts_user_idx` ON `google_contact_accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `google_contact_birthdays` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`google_account_id` text NOT NULL,
	`resource_name` text NOT NULL,
	`display_name` text NOT NULL,
	`birth_year` integer,
	`birth_month` integer NOT NULL,
	`birth_day` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`google_account_id`) REFERENCES `google_contact_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_contact_birthdays_account_resource_idx` ON `google_contact_birthdays` (`google_account_id`,`resource_name`);--> statement-breakpoint
CREATE INDEX `google_contact_birthdays_user_idx` ON `google_contact_birthdays` (`user_id`);