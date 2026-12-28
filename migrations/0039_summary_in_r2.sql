ALTER TABLE `run_parts` ADD `summary_key` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `summary_key` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `p95_ms` real;--> statement-breakpoint
ALTER TABLE `runs` ADD `failed_rate` real;