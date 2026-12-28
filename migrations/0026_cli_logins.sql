CREATE TABLE `cli_logins` (
	`id` text PRIMARY KEY NOT NULL,
	`user_code` text NOT NULL,
	`status` text NOT NULL,
	`label` text NOT NULL,
	`scopes` text NOT NULL,
	`ttl_days` integer NOT NULL,
	`account_id` text,
	`ip` text NOT NULL,
	`last_poll_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT "cli_logins_status_valid" CHECK("cli_logins"."status" IN ('pending', 'approved', 'denied', 'issued'))
);
--> statement-breakpoint
CREATE INDEX `cli_logins_user_code` ON `cli_logins` (`user_code`);--> statement-breakpoint
CREATE INDEX `cli_logins_ip_status` ON `cli_logins` (`ip`,`status`);--> statement-breakpoint
CREATE INDEX `cli_logins_expires` ON `cli_logins` (`expires_at`);