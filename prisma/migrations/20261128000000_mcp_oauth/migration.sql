-- CreateTable
CREATE TABLE `oauth_clients` (
    `id` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(512) NOT NULL,
    `kind` ENUM('CIMD', 'DCR') NOT NULL,
    `clientName` VARCHAR(191) NOT NULL,
    `redirectUris` JSON NOT NULL,
    `fetchedAt` DATETIME(3) NULL,
    `cacheUntil` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `oauth_clients_clientId_key`(`clientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `oauth_codes` (
    `id` VARCHAR(191) NOT NULL,
    `codeHash` CHAR(64) NOT NULL,
    `clientId` VARCHAR(512) NOT NULL,
    `clientName` VARCHAR(191) NOT NULL,
    `redirectUri` TEXT NOT NULL,
    `codeChallenge` VARCHAR(191) NOT NULL,
    `resource` VARCHAR(512) NULL,
    `sessionVersion` INTEGER NOT NULL,
    `passwordMac` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `grantId` VARCHAR(191) NULL,

    UNIQUE INDEX `oauth_codes_codeHash_key`(`codeHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `oauth_grants` (
    `id` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(512) NOT NULL,
    `clientName` VARCHAR(191) NOT NULL,
    `sessionVersion` INTEGER NOT NULL,
    `passwordMac` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastUsedAt` DATETIME(3) NULL,
    `lastIp` VARCHAR(191) NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `oauth_tokens` (
    `id` VARCHAR(191) NOT NULL,
    `grantId` VARCHAR(191) NOT NULL,
    `kind` ENUM('ACCESS', 'REFRESH') NOT NULL,
    `tokenHash` CHAR(64) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `rotatedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `oauth_tokens_tokenHash_key`(`tokenHash`),
    INDEX `oauth_tokens_grantId_idx`(`grantId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `oauth_tokens` ADD CONSTRAINT `oauth_tokens_grantId_fkey` FOREIGN KEY (`grantId`) REFERENCES `oauth_grants`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
