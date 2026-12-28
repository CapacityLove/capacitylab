CREATE TABLE `agent_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`region` text NOT NULL,
	`job_url` text NOT NULL,
	`result_url` text NOT NULL,
	`go_url` text,
	`run_token` text,
	`max_seconds` integer NOT NULL,
	`status` text NOT NULL,
	`stop_requested` integer DEFAULT false NOT NULL,
	`agent_id` text,
	`created_at` integer NOT NULL,
	`claimed_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `agent_jobs_region_status` ON `agent_jobs` (`region`,`status`);--> statement-breakpoint
CREATE INDEX `agent_jobs_run` ON `agent_jobs` (`run_id`);