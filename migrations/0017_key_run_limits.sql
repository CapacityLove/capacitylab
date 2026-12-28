ALTER TABLE `keys` ADD `max_request_bytes` integer DEFAULT 2097152 NOT NULL;--> statement-breakpoint
ALTER TABLE `keys` ADD `max_workflows` integer DEFAULT 32 NOT NULL;--> statement-breakpoint
ALTER TABLE `keys` ADD `max_secrets` integer DEFAULT 16 NOT NULL;