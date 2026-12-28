ALTER TABLE `keys` ADD `clerk_user_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `keys_clerk_user_id_unique` ON `keys` (`clerk_user_id`);