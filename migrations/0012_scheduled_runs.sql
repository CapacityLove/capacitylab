CREATE TABLE `scheduled_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`spec_hash` text NOT NULL,
	`request` text,
	`origin` text NOT NULL,
	`start_at` integer NOT NULL,
	`deadline` integer NOT NULL,
	`status` text NOT NULL,
	`run_id` text,
	`error_code` text,
	`error_message` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduled_runs_key_idempotency` ON `scheduled_runs` (`key_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `scheduled_runs_status_start` ON `scheduled_runs` (`status`,`start_at`);