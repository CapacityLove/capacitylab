CREATE TABLE `local_uploads` (
	`run_id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`access_key_id` text,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `local_uploads_key` ON `local_uploads` (`key_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`kind` text NOT NULL,
	`url` text NOT NULL,
	`events` text NOT NULL,
	`tags` text NOT NULL,
	`hosts` text NOT NULL,
	`template` text,
	`failures` integer NOT NULL,
	`created_at` integer NOT NULL,
	`disabled_at` integer,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "notifications_kind_valid" CHECK("notifications"."kind" IN ('webhook', 'slack', 'teams', 'discord'))
);
--> statement-breakpoint
CREATE INDEX `notifications_key` ON `notifications` (`key_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `run_server_metrics` (
	`run_id` text PRIMARY KEY NOT NULL,
	`source` text,
	`attempts` integer NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`result` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `run_server_metrics_due` ON `run_server_metrics` (`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `suite_runs` (
	`suite_id` text NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	`gate` integer NOT NULL,
	`price` integer NOT NULL,
	`request` text,
	`window_ms` integer NOT NULL,
	`run_ms` integer NOT NULL,
	`origins` text NOT NULL,
	`schedule_id` text,
	`outcome` text,
	`exit_code` integer,
	`error_code` text,
	`error_message` text,
	`ended_at` integer,
	PRIMARY KEY(`suite_id`, `position`),
	FOREIGN KEY (`suite_id`) REFERENCES `suites`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `suite_runs_schedule` ON `suite_runs` (`schedule_id`);--> statement-breakpoint
CREATE TABLE `suites` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`access_key_id` text,
	`idempotency_key` text NOT NULL,
	`spec_hash` text NOT NULL,
	`name` text NOT NULL,
	`run_order` text NOT NULL,
	`on_fail` text NOT NULL,
	`origin` text NOT NULL,
	`price` integer NOT NULL,
	`created_at` integer NOT NULL,
	`stopped_at` integer,
	`finished_at` integer,
	`exit_code` integer,
	`checked_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`access_key_id`) REFERENCES `access_keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `suites_key_idempotency` ON `suites` (`key_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `suites_open` ON `suites` (`finished_at`,`checked_at`);--> statement-breakpoint
DROP INDEX `webhook_deliveries_run_id_unique`;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `suite_id` text;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `notification_id` text;--> statement-breakpoint
ALTER TABLE `webhook_deliveries` ADD `event` text;--> statement-breakpoint
CREATE INDEX `webhook_deliveries_run` ON `webhook_deliveries` (`run_id`);--> statement-breakpoint
ALTER TABLE `keys` ADD `max_machines` integer DEFAULT 8 NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `armed_until` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `source` text;