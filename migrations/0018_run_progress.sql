ALTER TABLE `run_parts` ADD `progress` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `stop_requested_at` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `progress` text;