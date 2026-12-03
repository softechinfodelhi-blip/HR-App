-- CreateEnum
CREATE TYPE "SaturdayTiming" AS ENUM ('same', 'own');

-- AlterTable
ALTER TABLE "offices" ADD COLUMN "saturday_timing" "SaturdayTiming" NOT NULL DEFAULT 'same',
ADD COLUMN "sat_start_time" VARCHAR(5) NOT NULL DEFAULT '09:00',
ADD COLUMN "sat_end_time" VARCHAR(5) NOT NULL DEFAULT '18:00',
ADD COLUMN "sat_full_day_hours" DECIMAL(4,2) NOT NULL DEFAULT 9,
ADD COLUMN "sat_min_half_day_hours" DECIMAL(4,2) NOT NULL DEFAULT 4.5,
ADD COLUMN "sat_grace_minutes" INTEGER NOT NULL DEFAULT 0;

-- Existing offices keep the weekday rules on Saturdays. The Saturday fields start as a copy of the weekday ones.
UPDATE "offices" SET "sat_start_time" = "start_time", "sat_end_time" = "end_time", "sat_full_day_hours" = "full_day_hours",
  "sat_min_half_day_hours" = "min_half_day_hours", "sat_grace_minutes" = "grace_minutes";
