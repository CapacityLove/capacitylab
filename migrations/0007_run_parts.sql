CREATE TABLE `run_parts` (
	`run_id` text NOT NULL,
	`part` integer NOT NULL,
	`region` text NOT NULL,
	`weight` integer NOT NULL,
	`segment` text NOT NULL,
	`token_hash` text NOT NULL,
	`credits_per_minute` integer NOT NULL,
	`price` integer NOT NULL,
	`status` text NOT NULL,
	`claimed_at` integer,
	`finished_at` integer,
	`summary` text,
	`exit_code` integer,
	`exit_reason` text,
	PRIMARY KEY(`run_id`, `part`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_parts_token_unique` ON `run_parts` (`token_hash`);