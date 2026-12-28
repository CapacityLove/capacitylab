-- agent_jobs, run_parts и scheduled_runs пересобираются ради CHECK статуса: к готовой таблице SQLite его не добавляет.
-- На них никто не ссылается, поэтому DROP не задевает внешние ключи. PRAGMA foreign_keys от drizzle-kit убран: файл
-- идёт одной транзакцией, а внутри неё он не действует.
CREATE TABLE `__new_agent_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`region` text NOT NULL,
	`job_url` text NOT NULL,
	`result_url` text NOT NULL,
	`go_url` text,
	`run_token` text,
	`max_seconds` integer NOT NULL,
	`engine` text,
	`status` text NOT NULL,
	`stop_requested` integer DEFAULT false NOT NULL,
	`agent_id` text,
	`created_at` integer NOT NULL,
	`claimed_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_jobs_status_valid" CHECK("__new_agent_jobs"."status" IN ('queued', 'running', 'finished', 'expired'))
);
--> statement-breakpoint
INSERT INTO `__new_agent_jobs`("id", "run_id", "region", "job_url", "result_url", "go_url", "run_token", "max_seconds", "engine", "status", "stop_requested", "agent_id", "created_at", "claimed_at") SELECT "id", "run_id", "region", "job_url", "result_url", "go_url", "run_token", "max_seconds", "engine", "status", "stop_requested", "agent_id", "created_at", "claimed_at" FROM `agent_jobs`;--> statement-breakpoint
DROP TABLE `agent_jobs`;--> statement-breakpoint
ALTER TABLE `__new_agent_jobs` RENAME TO `agent_jobs`;--> statement-breakpoint
CREATE INDEX `agent_jobs_status_region` ON `agent_jobs` (`status`,`region`);--> statement-breakpoint
CREATE INDEX `agent_jobs_run` ON `agent_jobs` (`run_id`);--> statement-breakpoint
CREATE INDEX `ledger_ref` ON `ledger` (`ref`);--> statement-breakpoint
CREATE INDEX `ledger_run` ON `ledger` (`run_id`);--> statement-breakpoint
CREATE INDEX `runs_status_created` ON `runs` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_machines_held` ON `runs` (`finished_at`) WHERE "runs"."machines_gone_at" IS NULL;--> statement-breakpoint
CREATE TABLE `__new_run_parts` (
	`run_id` text NOT NULL,
	`part` integer NOT NULL,
	`region` text NOT NULL,
	`weight` integer NOT NULL,
	`segment` text NOT NULL,
	`token_hash` text NOT NULL,
	`credits_per_minute` integer NOT NULL,
	`price` integer NOT NULL,
	`status` text NOT NULL,
	`machine_id` text,
	`claimed_at` integer,
	`finished_at` integer,
	`summary` text,
	`summary_v1` text,
	`exit_code` integer,
	`exit_reason` text,
	`progress` text,
	PRIMARY KEY(`run_id`, `part`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "run_parts_status_valid" CHECK("__new_run_parts"."status" IN ('starting', 'ready', 'running', 'done', 'lost'))
);
--> statement-breakpoint
INSERT INTO `__new_run_parts`("run_id", "part", "region", "weight", "segment", "token_hash", "credits_per_minute", "price", "status", "machine_id", "claimed_at", "finished_at", "summary", "summary_v1", "exit_code", "exit_reason", "progress") SELECT "run_id", "part", "region", "weight", "segment", "token_hash", "credits_per_minute", "price", "status", "machine_id", "claimed_at", "finished_at", "summary", "summary_v1", "exit_code", "exit_reason", "progress" FROM `run_parts`;--> statement-breakpoint
DROP TABLE `run_parts`;--> statement-breakpoint
ALTER TABLE `__new_run_parts` RENAME TO `run_parts`;--> statement-breakpoint
CREATE UNIQUE INDEX `run_parts_token_unique` ON `run_parts` (`token_hash`);--> statement-breakpoint
CREATE TABLE `__new_scheduled_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`access_key_id` text,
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
	`step` text,
	`program` text,
	`next_id` text,
	`window_ms` integer,
	`run_ms` integer,
	`hosts` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`access_key_id`) REFERENCES `access_keys`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "scheduled_runs_status_valid" CHECK("__new_scheduled_runs"."status" IN ('scheduled', 'launching', 'started', 'failed', 'cancelled'))
);
--> statement-breakpoint
INSERT INTO `__new_scheduled_runs`("id", "key_id", "access_key_id", "idempotency_key", "spec_hash", "request", "origin", "start_at", "deadline", "status", "run_id", "error_code", "error_message", "step", "program", "next_id", "window_ms", "run_ms", "hosts", "created_at", "updated_at") SELECT "id", "key_id", "access_key_id", "idempotency_key", "spec_hash", "request", "origin", "start_at", "deadline", "status", "run_id", "error_code", "error_message", "step", "program", "next_id", "window_ms", "run_ms", "hosts", "created_at", "updated_at" FROM `scheduled_runs`;--> statement-breakpoint
DROP TABLE `scheduled_runs`;--> statement-breakpoint
ALTER TABLE `__new_scheduled_runs` RENAME TO `scheduled_runs`;--> statement-breakpoint
CREATE UNIQUE INDEX `scheduled_runs_key_idempotency` ON `scheduled_runs` (`key_id`,`idempotency_key`);--> statement-breakpoint
CREATE INDEX `scheduled_runs_status_start` ON `scheduled_runs` (`status`,`start_at`);