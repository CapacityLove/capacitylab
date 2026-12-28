CREATE TABLE `invite_claims` (
	`invite_id` text NOT NULL,
	`key_id` text NOT NULL,
	`request_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`invite_id`, `key_id`),
	FOREIGN KEY (`invite_id`) REFERENCES `invites`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`key_id`) REFERENCES `keys`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
-- Инвайты, уже использованные до этой таблицы, — по строкам `invite:<id>` журнала: повтор не потратит use.
INSERT OR IGNORE INTO `invite_claims` (`invite_id`, `key_id`, `request_id`, `created_at`)
SELECT `invites`.`id`, `ledger`.`key_id`, 'ledger', `ledger`.`created_at`
FROM `ledger` JOIN `invites` ON `ledger`.`ref` = 'invite:' || `invites`.`id`;
