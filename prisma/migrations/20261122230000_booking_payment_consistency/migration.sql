-- Apply with all old app/worker replicas stopped, after check-minh-migration.ts.
-- MySQL DDL commits implicitly. Back up first and inspect failed migrations
-- before using Prisma migrate resolve. This script never deletes booking data.
-- DropIndex
DROP INDEX `payments_status_idx` ON `payments`;

-- AlterTable
ALTER TABLE `showtime_seats` ADD COLUMN `owner_booking_id` VARCHAR(191) NULL,
    ADD COLUMN `reservation_id` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `bookings` ADD COLUMN `reservation_id` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `payments` ADD COLUMN `check_count` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `checkout_bank` VARCHAR(191) NULL,
    ADD COLUMN `checkout_url` TEXT NULL,
    ADD COLUMN `lease_token` VARCHAR(191) NULL,
    ADD COLUMN `lease_until` DATETIME(3) NULL,
    ADD COLUMN `next_check_at` DATETIME(3) NULL,
    ADD COLUMN `protect_until` DATETIME(3) NULL,
    ADD COLUMN `review_required` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `reservations` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `showtime_id` VARCHAR(191) NOT NULL,
    `start_by` DATETIME(3) NOT NULL,
    `status` ENUM('ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `reservations_status_start_by_idx`(`status`, `start_by`),
    INDEX `reservations_user_id_showtime_id_idx`(`user_id`, `showtime_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `checkout_keys` (
    `id` VARCHAR(191) NOT NULL,
    `booking_id` VARCHAR(191) NOT NULL,
    `key` VARCHAR(100) NOT NULL,
    `fingerprint` VARCHAR(64) NOT NULL,
    `payment_id` VARCHAR(191) NOT NULL,

    UNIQUE INDEX `checkout_keys_booking_id_key_key`(`booking_id`, `key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `payment_events` (
    `id` VARCHAR(191) NOT NULL,
    `payment_id` VARCHAR(191) NOT NULL,
    `source` VARCHAR(30) NOT NULL,
    `outcome` VARCHAR(40) NOT NULL,
    `response_code` VARCHAR(191) NULL,
    `transaction_status` VARCHAR(191) NULL,
    `transaction_no` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `payment_events_payment_id_created_at_idx`(`payment_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `outbox_messages` (
    `id` VARCHAR(191) NOT NULL,
    `dedupe_key` VARCHAR(191) NOT NULL,
    `booking_id` VARCHAR(191) NOT NULL,
    `status` ENUM('PENDING', 'PROCESSING', 'SENT', 'DEAD', 'SKIPPED') NOT NULL DEFAULT 'PENDING',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `next_attempt_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lease_token` VARCHAR(191) NULL,
    `lease_until` DATETIME(3) NULL,
    `last_error` VARCHAR(200) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `sent_at` DATETIME(3) NULL,

    UNIQUE INDEX `outbox_messages_dedupe_key_key`(`dedupe_key`),
    INDEX `outbox_messages_status_next_attempt_at_idx`(`status`, `next_attempt_at`),
    INDEX `outbox_messages_status_lease_until_idx`(`status`, `lease_until`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `showtime_seats_reservation_id_idx` ON `showtime_seats`(`reservation_id`);

-- CreateIndex
CREATE INDEX `showtime_seats_owner_booking_id_idx` ON `showtime_seats`(`owner_booking_id`);

-- CreateIndex
CREATE UNIQUE INDEX `bookings_reservation_id_key` ON `bookings`(`reservation_id`);

-- CreateIndex
CREATE INDEX `payments_status_next_check_at_idx` ON `payments`(`status`, `next_check_at`);

-- AddForeignKey
ALTER TABLE `showtime_seats` ADD CONSTRAINT `showtime_seats_reservation_id_fkey` FOREIGN KEY (`reservation_id`) REFERENCES `reservations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `showtime_seats` ADD CONSTRAINT `showtime_seats_owner_booking_id_fkey` FOREIGN KEY (`owner_booking_id`) REFERENCES `bookings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `bookings` ADD CONSTRAINT `bookings_reservation_id_fkey` FOREIGN KEY (`reservation_id`) REFERENCES `reservations`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `reservations` ADD CONSTRAINT `reservations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `reservations` ADD CONSTRAINT `reservations_showtime_id_fkey` FOREIGN KEY (`showtime_id`) REFERENCES `showtimes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `checkout_keys` ADD CONSTRAINT `checkout_keys_payment_id_fkey` FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_events` ADD CONSTRAINT `payment_events_payment_id_fkey` FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `outbox_messages` ADD CONSTRAINT `outbox_messages_booking_id_fkey` FOREIGN KEY (`booking_id`) REFERENCES `bookings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- Preserve booking history and provide identities for existing owners.
INSERT INTO reservations (id, user_id, showtime_id, start_by, status, created_at)
SELECT id, user_id, showtime_id, COALESCE(expires_at, created_at),
  CASE status WHEN 'CONFIRMED' THEN 'CONSUMED' WHEN 'PENDING' THEN 'ACTIVE'
    WHEN 'EXPIRED' THEN 'EXPIRED' ELSE 'RELEASED' END, created_at FROM bookings;
UPDATE bookings SET reservation_id=id;
UPDATE showtime_seats s JOIN booking_seats bs ON bs.showtime_seat_id=s.id
JOIN bookings b ON b.id=bs.booking_id AND b.status IN ('PENDING','CONFIRMED')
SET s.reservation_id=b.reservation_id, s.owner_booking_id=b.id;

-- Unbooked legacy holds are grouped by customer and screening. Freeze their
-- earliest existing deadline rather than granting fresh time during deployment.
CREATE TEMPORARY TABLE legacy_unbooked_holds AS
SELECT UUID() AS id, held_by_user_id AS user_id, showtime_id, MIN(hold_expires_at) AS start_by
FROM showtime_seats WHERE status='HELD' AND reservation_id IS NULL
GROUP BY held_by_user_id, showtime_id;
INSERT INTO reservations (id, user_id, showtime_id, start_by, status)
SELECT id, user_id, showtime_id, start_by, 'ACTIVE' FROM legacy_unbooked_holds;
UPDATE showtime_seats s JOIN legacy_unbooked_holds r ON r.user_id=s.held_by_user_id AND r.showtime_id=s.showtime_id
SET s.reservation_id=r.id, s.hold_expires_at=r.start_by WHERE s.status='HELD' AND s.reservation_id IS NULL;
DROP TEMPORARY TABLE legacy_unbooked_holds;

-- Existing pending attempts may already have charged the customer. Query them,
-- including attempts belonging to bookings that the old code already closed.
UPDATE payments p JOIN bookings b ON b.id=p.booking_id
SET p.protect_until=COALESCE(b.expires_at, p.created_at), p.next_check_at=CURRENT_TIMESTAMP(3)
WHERE p.status='PENDING';
INSERT INTO payment_events (id, payment_id, source, outcome)
SELECT UUID(), id, 'MIGRATION', 'LEGACY_IMPORTED' FROM payments;
