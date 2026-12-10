-- Invoices created with an amount still to be confirmed (PATCH /api/v1/invoices/{id}).
ALTER TABLE `invoices` ADD COLUMN `provisional` BOOLEAN NOT NULL DEFAULT false;
