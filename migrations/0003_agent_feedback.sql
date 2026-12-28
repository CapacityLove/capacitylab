CREATE TABLE `feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`run_id` text,
	`source` text NOT NULL,
	`message` text NOT NULL,
	`status` text NOT NULL,
	`reply` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "feedback_source_valid" CHECK("feedback"."source" IN ('agent', 'generator')),
	CONSTRAINT "feedback_status_valid" CHECK("feedback"."status" IN ('open', 'answered', 'closed'))
);
--> statement-breakpoint
CREATE INDEX `feedback_key_created` ON `feedback` (`key_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `feedback_status_created` ON `feedback` (`status`,`created_at`);