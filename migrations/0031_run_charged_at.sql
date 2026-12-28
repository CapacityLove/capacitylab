ALTER TABLE `runs` ADD `charged_at` integer;
--> statement-breakpoint
-- Прогоны до резервов списывались той же транзакцией, что их записывала.
UPDATE `runs` SET `charged_at` = `created_at`;
