-- One-time email code an admin must collect before creating a customer.
CREATE TABLE "SignupCode" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumedAt" TIMESTAMP(3),
    "invalidatedAt" TIMESTAMP(3),
    "adminId" UUID NOT NULL,
    "requestIp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignupCode_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SignupCode_email_createdAt_idx" ON "SignupCode"("email", "createdAt");
CREATE INDEX "SignupCode_expiresAt_idx" ON "SignupCode"("expiresAt");

ALTER TABLE "SignupCode" ADD CONSTRAINT "SignupCode_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "Admin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
