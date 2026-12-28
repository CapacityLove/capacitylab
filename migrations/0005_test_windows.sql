CREATE TABLE `test_windows` (
	`key_id` text NOT NULL,
	`host` text NOT NULL,
	`tz` text NOT NULL,
	`windows` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`key_id`, `host`),
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
