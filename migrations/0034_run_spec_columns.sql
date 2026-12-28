CREATE TABLE `run_regions` (
	`run_id` text NOT NULL,
	`region` text NOT NULL,
	PRIMARY KEY(`run_id`, `region`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `run_tags` (
	`run_id` text NOT NULL,
	`tag` text NOT NULL,
	PRIMARY KEY(`run_id`, `tag`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `run_targets` (
	`run_id` text NOT NULL,
	`origin` text NOT NULL,
	PRIMARY KEY(`run_id`, `origin`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `runs` ADD `smoke` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `target_origin` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `title` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `digest` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `run_seconds` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `t0_ms` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `overlapped` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Перенос признаков из spec уже записанных прогонов: дальше их пишет вставка прогона (src/run-facts.ts).
UPDATE `runs` SET
  `smoke` = coalesce(json_extract(`spec`, '$.smoke'), 0),
  `target_origin` = json_extract(`spec`, '$.target_origin'),
  `title` = json_extract(`spec`, '$.title'),
  `digest` = json_extract(`spec`, '$.digest'),
  `run_seconds` = json_extract(`spec`, '$.duration_s') + coalesce(json_extract(`spec`, '$.overhead_s'), 0) + coalesce(json_extract(`spec`, '$.drain_s'), 0),
  `t0_ms` = json_extract(`spec`, '$.t0_ms'),
  `overlapped` = coalesce(json_extract(`spec`, '$.overlapped'), 0),
  `spec` = json_remove(`spec`, '$.t0_ms', '$.overlapped');--> statement-breakpoint
INSERT OR IGNORE INTO `run_targets` (`run_id`, `origin`)
  SELECT `runs`.`id`, `origin`.`value` FROM `runs`, json_each(coalesce(json_extract(`runs`.`spec`, '$.target_origins'), json_array(json_extract(`runs`.`spec`, '$.target_origin')))) AS `origin`
  WHERE `origin`.`value` IS NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `run_regions` (`run_id`, `region`)
  SELECT `id`, json_extract(`spec`, '$.region') FROM `runs` WHERE json_extract(`spec`, '$.region') IS NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `run_regions` (`run_id`, `region`)
  SELECT `runs`.`id`, json_extract(`part`.`value`, '$.region') FROM `runs`, json_each(json_extract(`runs`.`spec`, '$.regions')) AS `part`
  WHERE json_extract(`part`.`value`, '$.region') IS NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `run_tags` (`run_id`, `tag`)
  SELECT `runs`.`id`, `tag`.`value` FROM `runs`, json_each(`runs`.`spec`, '$.tags') AS `tag`;
