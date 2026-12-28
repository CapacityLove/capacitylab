CREATE TABLE `key_limits` (
	`access_key_id` text PRIMARY KEY NOT NULL,
	`max_run_credits` integer,
	`max_day_credits` integer,
	`max_month_credits` integer,
	`max_rps` integer,
	`allowed_hosts` text
);
