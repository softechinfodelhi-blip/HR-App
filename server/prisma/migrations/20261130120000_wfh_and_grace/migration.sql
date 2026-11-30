-- AlterTable
ALTER TABLE "offices" ADD COLUMN "grace_minutes" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "wfh_requests" (
    "id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "from_date" DATE NOT NULL,
    "to_date" DATE NOT NULL,
    "days" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RequestStatus" NOT NULL DEFAULT 'pending',
    "created_by_id" UUID,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "comment" TEXT,
    "escalated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wfh_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "wfh_requests_employee_id_from_date_idx" ON "wfh_requests"("employee_id", "from_date");

-- CreateIndex
CREATE INDEX "wfh_requests_status_idx" ON "wfh_requests"("status");

-- AddForeignKey
ALTER TABLE "wfh_requests" ADD CONSTRAINT "wfh_requests_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
