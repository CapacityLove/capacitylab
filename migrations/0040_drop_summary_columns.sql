-- Сводки лежат в R2: перенос сверен побайтно, summary_v1 выгружена в archive/summary_v1.json
-- бакета capacitylab-edge-reports. Колонок уже нет в схеме drizzle, поэтому миграция написана вручную.
ALTER TABLE `runs` DROP COLUMN `summary`;--> statement-breakpoint
ALTER TABLE `runs` DROP COLUMN `summary_v1`;--> statement-breakpoint
ALTER TABLE `run_parts` DROP COLUMN `summary`;--> statement-breakpoint
ALTER TABLE `run_parts` DROP COLUMN `summary_v1`;
