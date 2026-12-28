CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`label` text NOT NULL,
	`max_rps` integer NOT NULL,
	`max_duration_s` integer NOT NULL,
	`credits` integer NOT NULL,
	`max_uses` integer NOT NULL,
	`used_count` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT "invites_max_uses_positive" CHECK("invites"."max_uses" > 0),
	CONSTRAINT "invites_used_within_max" CHECK("invites"."used_count" >= 0 AND "invites"."used_count" <= "invites"."max_uses")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `invites_token_hash_unique` ON `invites` (`token_hash`);