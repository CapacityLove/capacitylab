CREATE TABLE `warm_machines` (
	`machine_id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`size` text NOT NULL,
	`image` text NOT NULL,
	`version` text,
	`created_at` integer NOT NULL,
	`ready_at` integer,
	`run_id` text,
	`taken_at` integer,
	`failed_at` integer
);
--> statement-breakpoint
ALTER TABLE `runs` ADD `launch` text;