-- CreateEnum
CREATE TYPE "CorrectionKind" AS ENUM ('correction', 'client_visit');

-- AlterTable
ALTER TABLE "correction_requests" ADD COLUMN "kind" "CorrectionKind" NOT NULL DEFAULT 'correction',
ADD COLUMN "client" TEXT,
ADD COLUMN "left_at" VARCHAR(5);
