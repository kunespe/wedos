CREATE TABLE `api_tokens` (
	`id` int AUTO_INCREMENT NOT NULL,
	`name` varchar(80) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`ip_allowlist` json NOT NULL,
	`scopes` json NOT NULL,
	`created_by_id` int,
	`last_used_at` datetime,
	`revoked_at` datetime,
	`created_at` datetime NOT NULL,
	CONSTRAINT `api_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `api_tokens_hash` UNIQUE(`token_hash`)
);
--> statement-breakpoint
ALTER TABLE `services` ADD `suspended_reason` enum('billing','manual','abuse');--> statement-breakpoint
ALTER TABLE `services` ADD `suspended_at` datetime;--> statement-breakpoint
ALTER TABLE `services` ADD `suspension_notice` json;--> statement-breakpoint
ALTER TABLE `api_tokens` ADD CONSTRAINT `api_tokens_created_by_id_users_id_fk` FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `services_fakturor_subscription` ON `services` (`fakturor_subscription_id`);--> statement-breakpoint
UPDATE `services` SET `suspended_reason` = 'manual' WHERE `status` = 'suspended' AND `suspended_reason` IS NULL;
