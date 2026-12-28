CREATE TABLE `access_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_hint` text,
	`label` text NOT NULL,
	`scopes` text NOT NULL,
	`is_main` integer DEFAULT false NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`last_used_at` integer,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `access_keys_key_hash_unique` ON `access_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `access_keys_key` ON `access_keys` (`key_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `access_keys_main` ON `access_keys` (`key_id`) WHERE "access_keys"."is_main" = 1;--> statement-breakpoint
ALTER TABLE `runs` ADD `access_key_id` text REFERENCES access_keys(id);--> statement-breakpoint
ALTER TABLE `scheduled_runs` ADD `access_key_id` text REFERENCES access_keys(id);--> statement-breakpoint
INSERT INTO `access_keys` (`id`, `key_id`, `key_hash`, `key_hint`, `label`, `scopes`, `is_main`, `expires_at`, `revoked_at`, `last_used_at`, `created_by`, `created_at`)
SELECT 'ak_' || lower(hex(randomblob(8))), `id`, `key_hash`, `key_hint`, 'main', '["runs:read","runs:write","settings:write","keys:manage"]', 1, NULL, `revoked_at`, NULL, NULL, `created_at` FROM `keys` WHERE `id` NOT IN (SELECT `key_id` FROM `access_keys` WHERE `is_main` = 1);--> statement-breakpoint
UPDATE `runs` SET `access_key_id` = (SELECT `id` FROM `access_keys` WHERE `access_keys`.`key_id` = `runs`.`key_id` AND `access_keys`.`is_main` = 1) WHERE `access_key_id` IS NULL AND `status` IN ('starting', 'running');--> statement-breakpoint
UPDATE `scheduled_runs` SET `access_key_id` = (SELECT `id` FROM `access_keys` WHERE `access_keys`.`key_id` = `scheduled_runs`.`key_id` AND `access_keys`.`is_main` = 1) WHERE `access_key_id` IS NULL AND (`status` IN ('scheduled', 'launching') OR (`status` = 'started' AND `program` IS NOT NULL));
