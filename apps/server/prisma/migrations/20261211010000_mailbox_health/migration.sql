-- AlterTable
ALTER TABLE "users" ADD COLUMN "mailboxFailingSince" DATETIME;
ALTER TABLE "users" ADD COLUMN "mailboxLastError" TEXT;
ALTER TABLE "users" ADD COLUMN "mailboxAuthFailed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "mailboxAlertedAt" DATETIME;
ALTER TABLE "users" ADD COLUMN "mailboxLastOkAt" DATETIME;
