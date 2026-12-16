CREATE TABLE `birthdays` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`addressbook_href` text NOT NULL,
	`href` text NOT NULL,
	`uid` text,
	`display_name` text NOT NULL,
	`birth_year` integer,
	`birth_month` integer NOT NULL,
	`birth_day` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `caldav_accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `birthdays_account_href_idx` ON `birthdays` (`account_id`,`href`);--> statement-breakpoint
CREATE INDEX `birthdays_user_idx` ON `birthdays` (`user_id`);--> statement-breakpoint
ALTER TABLE `caldav_accounts` ADD `contacts_last_sync_at_ms` integer;--> statement-breakpoint
ALTER TABLE `caldav_accounts` ADD `contacts_last_sync_status` text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE `caldav_accounts` ADD `contacts_last_error` text;--> statement-breakpoint
ALTER TABLE `caldav_accounts` ADD `contacts_consecutive_failures` integer DEFAULT 0 NOT NULL;