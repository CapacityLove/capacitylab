CREATE TABLE `invite_drafts` (
	`invite_key` text PRIMARY KEY NOT NULL,
	`target` text,
	`environment` text,
	`steps` text,
	`peak` text,
	`region` text,
	`side_effects` text,
	`waf` text,
	`saved_at` integer NOT NULL,
	FOREIGN KEY (`invite_key`) REFERENCES `invites`(`token_hash`) ON UPDATE no action ON DELETE no action
);
