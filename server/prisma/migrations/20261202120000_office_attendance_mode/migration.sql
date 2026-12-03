-- CreateEnum
CREATE TYPE "AttendanceMode" AS ENUM ('fixed', 'flexible');

-- AlterTable
ALTER TABLE "offices" ADD COLUMN "attendance_mode" "AttendanceMode" NOT NULL DEFAULT 'fixed',
ADD COLUMN "end_time" VARCHAR(5) NOT NULL DEFAULT '18:00';

-- Existing offices keep their day: the end time is the start plus the full-day hours.
UPDATE "offices" SET "end_time" = to_char(('2000-01-01 ' || "start_time")::timestamp + make_interval(mins => round("full_day_hours" * 60)::int), 'HH24:MI');
