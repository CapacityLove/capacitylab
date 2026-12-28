CREATE TABLE `keys` (
	`id` text PRIMARY KEY NOT NULL,
	`key_hash` text NOT NULL,
	`label` text NOT NULL,
	`allowed_hosts` text NOT NULL,
	`max_rps` integer NOT NULL,
	`max_duration_s` integer NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `keys_key_hash_unique` ON `keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `ledger` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key_id` text NOT NULL,
	`amount` integer NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`run_id` text,
	`note` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ledger_amount_nonzero" CHECK("ledger"."amount" <> 0),
	CONSTRAINT "ledger_kind_valid" CHECK("ledger"."kind" IN ('grant', 'charge', 'refund', 'compensation'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_key_ref_unique` ON `ledger` (`key_id`,`ref`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`spec` text NOT NULL,
	`spec_hash` text NOT NULL,
	`job_payload` text,
	`price` integer NOT NULL,
	`status` text NOT NULL,
	`run_token_hash` text NOT NULL,
	`machine_id` text,
	`summary` text,
	`error` text,
	`created_at` integer NOT NULL,
	`claimed_at` integer,
	`finished_at` integer,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "runs_price_positive" CHECK("runs"."price" > 0),
	CONSTRAINT "runs_status_valid" CHECK("runs"."status" IN ('starting', 'running', 'done', 'failed', 'stopped'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_active_per_key` ON `runs` (`key_id`) WHERE "runs"."status" IN ('starting', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX `runs_key_idempotency_unique` ON `runs` (`key_id`,`idempotency_key`);