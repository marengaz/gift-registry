CREATE TABLE `household_members_new` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`google_subject` text,
	`email` text,
	`name` text NOT NULL,
	`accepted_at` integer,
	`created_at` integer NOT NULL,
	`role` text DEFAULT 'guest' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "household_members_role" CHECK(`role` IN ('administrator','collaborator','buyer','guest')),
	CONSTRAINT "household_members_name_not_empty" CHECK(length(trim(`name`)) > 0),
	CONSTRAINT "household_members_email_not_empty" CHECK(`email` IS NULL OR length(trim(`email`)) > 0),
	CONSTRAINT "household_members_link_consistent" CHECK((`user_id` IS NULL AND `google_subject` IS NULL AND `accepted_at` IS NULL) OR (`user_id` IS NOT NULL AND `google_subject` IS NOT NULL AND `accepted_at` IS NOT NULL AND `id` = `user_id`))
);
--> statement-breakpoint
INSERT INTO `household_members_new` (`id`, `user_id`, `google_subject`, `email`, `name`, `accepted_at`, `created_at`, `role`)
SELECT
	m.`user_id`,
	m.`user_id`,
	m.`google_subject`,
	lower(trim(u.`email`)),
	CASE WHEN length(trim(u.`name`)) > 0 THEN trim(u.`name`) ELSE lower(trim(u.`email`)) END,
	m.`accepted_at`,
	m.`accepted_at`,
	m.`role`
FROM `household_members` m
JOIN `user` u ON u.`id` = m.`user_id`;
--> statement-breakpoint
INSERT INTO `household_members_new` (`id`, `user_id`, `google_subject`, `email`, `name`, `accepted_at`, `created_at`, `role`)
SELECT
	'pending-' || MIN(i.`id`),
	NULL,
	NULL,
	lower(trim(i.`email`)),
	lower(trim(i.`email`)),
	NULL,
	MIN(i.`created_at`),
	COALESCE(
		(
			SELECT i2.`role` FROM `invitations` i2
			WHERE i2.`accepted_at` IS NULL AND lower(trim(i2.`email`)) = lower(trim(i.`email`))
			ORDER BY i2.`created_at` DESC, i2.`id` DESC
			LIMIT 1
		),
		'guest'
	)
FROM `invitations` i
WHERE i.`accepted_at` IS NULL
  AND length(trim(i.`email`)) > 0
  AND NOT EXISTS (SELECT 1 FROM `household_members_new` m WHERE m.`email` = lower(trim(i.`email`)))
  AND NOT EXISTS (
    SELECT 1 FROM `application_settings` s
    JOIN `user` su ON su.`id` = s.`administrator_id`
    WHERE s.`id` = 1 AND lower(trim(su.`email`)) = lower(trim(i.`email`))
  )
GROUP BY lower(trim(i.`email`));
--> statement-breakpoint
CREATE TABLE `grants_new` (
	`user_id` text NOT NULL,
	`list_id` text NOT NULL,
	`role` text NOT NULL,
	PRIMARY KEY(`user_id`, `list_id`),
	FOREIGN KEY (`user_id`) REFERENCES `household_members_new`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`list_id`) REFERENCES `lists`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "grants_role" CHECK(`role` IN ('contributor','buyer','viewer'))
);
--> statement-breakpoint
INSERT INTO `grants_new` (`user_id`, `list_id`, `role`)
SELECT `user_id`, `list_id`, `role` FROM `grants`;
--> statement-breakpoint
INSERT OR IGNORE INTO `grants_new` (`user_id`, `list_id`, `role`)
SELECT
	m.`id`,
	json_extract(g.`value`, '$.listId'),
	CASE json_extract(g.`value`, '$.role')
		WHEN 'collaborator' THEN 'contributor'
		ELSE json_extract(g.`value`, '$.role')
	END
FROM `household_members_new` m
JOIN `invitations` i ON lower(trim(i.`email`)) = m.`email`
JOIN json_each(CASE WHEN json_valid(i.`grants_json`) AND json_type(i.`grants_json`) = 'array' THEN i.`grants_json` ELSE '[]' END) g
WHERE m.`accepted_at` IS NULL
  AND m.`role` IN ('guest', 'buyer')
  AND i.`id` = (
    SELECT i2.`id` FROM `invitations` i2
    WHERE i2.`accepted_at` IS NULL AND lower(trim(i2.`email`)) = m.`email`
    ORDER BY i2.`created_at` DESC, i2.`id` DESC
    LIMIT 1
  )
  AND json_type(g.`value`) = 'object'
  AND (
    (m.`role` = 'guest' AND json_extract(g.`value`, '$.role') IN ('collaborator','contributor','buyer','viewer'))
    OR (m.`role` = 'buyer' AND json_extract(g.`value`, '$.role') IN ('collaborator','contributor'))
  )
  AND EXISTS (SELECT 1 FROM `lists` l WHERE l.`id` = json_extract(g.`value`, '$.listId'));
--> statement-breakpoint
CREATE TABLE `invitations_new` (
	`id` text PRIMARY KEY NOT NULL,
	`member_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`email` text NOT NULL,
	`expires_at` integer NOT NULL,
	`accepted_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`member_id`) REFERENCES `household_members_new`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `invitations_new` (`id`, `member_id`, `token_hash`, `email`, `expires_at`, `accepted_at`, `created_at`)
SELECT i.`id`, m.`id`, i.`token_hash`, lower(trim(i.`email`)), i.`expires_at`, i.`accepted_at`, i.`created_at`
FROM `invitations` i
JOIN `household_members_new` m ON m.`email` = lower(trim(i.`email`))
WHERE i.`accepted_at` IS NOT NULL OR m.`accepted_at` IS NULL;
--> statement-breakpoint
DROP TABLE `invitations`;
--> statement-breakpoint
DROP TABLE `grants`;
--> statement-breakpoint
DROP TABLE `household_members`;
--> statement-breakpoint
ALTER TABLE `household_members_new` RENAME TO `household_members`;
--> statement-breakpoint
ALTER TABLE `grants_new` RENAME TO `grants`;
--> statement-breakpoint
ALTER TABLE `invitations_new` RENAME TO `invitations`;
--> statement-breakpoint
CREATE UNIQUE INDEX `household_members_user_id_unique` ON `household_members` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `household_members_google_subject_unique` ON `household_members` (`google_subject`);
--> statement-breakpoint
CREATE UNIQUE INDEX `household_members_email_unique` ON `household_members` (`email`);
--> statement-breakpoint
CREATE UNIQUE INDEX `invitations_token_hash_unique` ON `invitations` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `invitations_member_index` ON `invitations` (`member_id`);
