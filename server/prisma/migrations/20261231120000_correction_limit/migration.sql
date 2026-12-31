-- How many corrections an employee may ask for in a month, per office. NULL: no limit.
-- AlterTable
ALTER TABLE "offices" ADD COLUMN "correction_limit" INTEGER DEFAULT 2;
