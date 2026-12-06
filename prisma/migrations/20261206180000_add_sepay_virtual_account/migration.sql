-- SePay virtual-account payments alongside VNPAY.
-- Adds the provider discriminator and the VA details the customer needs to transfer.
-- Additive only: no existing row is rewritten, no column is dropped.

ALTER TABLE `payments`
  MODIFY `method` ENUM('VNPAY', 'SEPAY') NOT NULL DEFAULT 'VNPAY';

ALTER TABLE `payments`
  ADD COLUMN `sepay_order_code` VARCHAR(191) NULL,
  ADD COLUMN `virtual_account_number` VARCHAR(191) NULL,
  ADD COLUMN `virtual_account_bank` VARCHAR(191) NULL,
  ADD COLUMN `virtual_account_holder` VARCHAR(191) NULL;

-- The provider guarantees order_code uniqueness per merchant; enforce it locally so a
-- duplicated webhook can be matched to exactly one payment.
CREATE UNIQUE INDEX `payments_sepay_order_code_key` ON `payments`(`sepay_order_code`);
