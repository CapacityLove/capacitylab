CREATE TABLE `run_load` (
	`run_id` text NOT NULL,
	`host` text NOT NULL,
	`request_rate` integer NOT NULL,
	PRIMARY KEY(`run_id`, `host`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `run_load_host` ON `run_load` (`host`);--> statement-breakpoint
CREATE TABLE `target_limits` (
	`key_id` text NOT NULL,
	`host` text NOT NULL,
	`max_request_rate` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`key_id`, `host`),
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
