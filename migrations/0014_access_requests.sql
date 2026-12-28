CREATE TABLE `access_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`note` text,
	`source` text,
	`status` text NOT NULL,
	`operator_note` text,
	`created_at` integer NOT NULL,
	`handled_at` integer,
	CONSTRAINT "access_requests_status_valid" CHECK("access_requests"."status" IN ('open', 'handled'))
);
--> statement-breakpoint
CREATE INDEX `access_requests_status_created` ON `access_requests` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `access_requests_email_status` ON `access_requests` (`email`,`status`);