DROP INDEX `runs_one_active_per_key`;--> statement-breakpoint
ALTER TABLE `runs` ADD `rps` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `runs_key_status` ON `runs` (`key_id`,`status`);--> statement-breakpoint
ALTER TABLE `invites` ADD `max_concurrent_runs` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE `keys` ADD `max_concurrent_runs` integer DEFAULT 5 NOT NULL;