ALTER TABLE `runs` ADD `refunded` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `runs` SET `refunded` = (SELECT COALESCE(SUM(`amount`), 0) FROM `ledger` WHERE `ledger`.`run_id` = `runs`.`id` AND `ledger`.`kind` = 'refund');
