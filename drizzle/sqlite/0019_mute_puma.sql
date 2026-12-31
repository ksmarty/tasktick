ALTER TABLE `user_settings` ADD `notify_push` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `user_settings` ADD `notify_apprise` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `user_settings` ADD `notify_home_assistant` integer DEFAULT true NOT NULL;