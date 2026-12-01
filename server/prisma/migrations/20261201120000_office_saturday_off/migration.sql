-- CreateEnum
CREATE TYPE "SaturdayOff" AS ENUM ('second_fourth', 'all', 'none');

-- AlterTable
ALTER TABLE "offices" ADD COLUMN "saturday_off" "SaturdayOff" NOT NULL DEFAULT 'second_fourth';
