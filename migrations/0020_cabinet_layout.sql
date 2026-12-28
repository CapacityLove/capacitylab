ALTER TABLE `keys` ADD `first_used_at` integer;--> statement-breakpoint
ALTER TABLE `keys` ADD `key_hint` text;--> statement-breakpoint
ALTER TABLE `keys` ADD `last_plan_digest` text;--> statement-breakpoint
ALTER TABLE `keys` ADD `last_plan_at` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `seq` integer;--> statement-breakpoint
UPDATE `runs` SET `seq` = (SELECT COUNT(*) FROM `runs` AS `earlier` WHERE `earlier`.`key_id` = `runs`.`key_id` AND (`earlier`.`created_at` < `runs`.`created_at` OR (`earlier`.`created_at` = `runs`.`created_at` AND `earlier`.`id` <= `runs`.`id`)));--> statement-breakpoint
UPDATE `keys` SET `first_used_at` = (SELECT MIN(`created_at`) FROM `runs` WHERE `runs`.`key_id` = `keys`.`id`) WHERE `first_used_at` IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `runs_key_seq` ON `runs` (`key_id`,`seq`);