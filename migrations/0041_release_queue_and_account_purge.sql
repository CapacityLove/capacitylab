ALTER TABLE `keys` ADD `delete_requested_at` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `release_tried_at` integer;;--> statement-breakpoint
ALTER TABLE `runs` ADD `release_alerted_at` integer;--> statement-breakpoint
-- Прежний код писал обращение сразу при закрытии: о придержанных возвратах оператор уже знает.
UPDATE `runs` SET `release_alerted_at` = `finished_at` WHERE `finished_at` IS NOT NULL AND `machines_gone_at` IS NULL;
