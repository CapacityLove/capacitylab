CREATE TABLE `baselines` (
	`key_id` text NOT NULL,
	`target` text NOT NULL,
	`run_id` text NOT NULL,
	`pinned_at` integer NOT NULL,
	PRIMARY KEY(`key_id`, `target`),
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
