-- До задачи 10 правда о секрете ключа main — keys.key_hash (syncMainKey догонял access_keys лениво).
-- Перед удалением колонки догоняем всё: счёт без ключа main получает его, расходящийся хэш выравнивается.
INSERT INTO `access_keys` (`id`, `key_id`, `key_hash`, `key_hint`, `label`, `scopes`, `is_main`, `expires_at`, `revoked_at`, `last_used_at`, `created_by`, `created_at`)
SELECT 'ak_' || lower(hex(randomblob(8))), `id`, `key_hash`, `key_hint`, 'main', '["runs:read","runs:write","settings:write","keys:manage"]', 1, NULL, `revoked_at`, NULL, NULL, `created_at` FROM `keys` WHERE `id` NOT IN (SELECT `key_id` FROM `access_keys` WHERE `is_main` = 1);--> statement-breakpoint
UPDATE `access_keys` SET `key_hash` = (SELECT `key_hash` FROM `keys` WHERE `keys`.`id` = `access_keys`.`key_id`), `key_hint` = (SELECT `key_hint` FROM `keys` WHERE `keys`.`id` = `access_keys`.`key_id`) WHERE `is_main` = 1 AND `key_hash` <> (SELECT `key_hash` FROM `keys` WHERE `keys`.`id` = `access_keys`.`key_id`);--> statement-breakpoint
DROP INDEX `keys_key_hash_unique`;--> statement-breakpoint
ALTER TABLE `keys` DROP COLUMN `key_hash`;
