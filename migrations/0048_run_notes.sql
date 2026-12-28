CREATE TABLE `run_marks` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`at_ms` integer NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `run_marks_run` ON `run_marks` (`run_id`,`at_ms`);--> statement-breakpoint
ALTER TABLE `run_shares` ADD `notes` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `name` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `note` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `edited_at` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `profile` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `outcome` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `purged_at` integer;--> statement-breakpoint
CREATE INDEX `runs_key_created` ON `runs` (`key_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `runs_key_outcome` ON `runs` (`key_id`,`outcome`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_key_profile` ON `runs` (`key_id`,`profile`,`created_at`);--> statement-breakpoint
CREATE INDEX `runs_no_outcome` ON `runs` (`finished_at`) WHERE "runs"."outcome" IS NULL AND "runs"."finished_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `runs_unpurged` ON `runs` (`deleted_at`) WHERE "runs"."deleted_at" IS NOT NULL AND "runs"."purged_at" IS NULL;--> statement-breakpoint
-- Профиль прежних прогонов — из команды клиента, тем же правилом, что profileOf в src/run-facts.ts. Исходы доводит cron.
UPDATE `runs` SET `profile` = (
	SELECT substr(rest, 1, instr(rest, ' ') - 1) FROM (
		SELECT substr(cmd, instr(cmd, ' --profile ') + 11) || ' ' AS rest FROM (
			SELECT json_extract(`runs`.`spec`, '$.client.command') AS cmd
		)
	)
) WHERE instr(coalesce(json_extract(`spec`, '$.client.command'), ''), ' --profile ') > 0;
