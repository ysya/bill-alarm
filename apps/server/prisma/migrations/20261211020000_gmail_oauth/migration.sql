-- AlterTable
ALTER TABLE "users" ADD COLUMN "mailboxProvider" TEXT NOT NULL DEFAULT 'imap';
ALTER TABLE "users" ADD COLUMN "googleEmail" TEXT;
ALTER TABLE "users" ADD COLUMN "googleClientId" TEXT;
ALTER TABLE "users" ADD COLUMN "googleClientSecret" TEXT;
ALTER TABLE "users" ADD COLUMN "googleRefreshToken" TEXT;
