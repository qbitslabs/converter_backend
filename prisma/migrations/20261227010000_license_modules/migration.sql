-- CreateEnum
CREATE TYPE "CheckoutOrderStatus" AS ENUM ('PENDING', 'PAID', 'FAILED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN "extraDevices" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "moduleCore" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "moduleMusic" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "moduleVideo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "licenseExpiresAt" TIMESTAMP(3);

-- Existing paid licenses bought the original converter. Grant Core only.
UPDATE "User" SET "moduleCore" = true WHERE "paymentDone" = true;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN "grantCore" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "grantMusic" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "grantVideo" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "extraDevices" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Payment" ADD COLUMN "checkoutOrderId" UUID;

-- Historical captured payments for paid users granted Core.
UPDATE "Payment" SET "grantCore" = true WHERE "status" = 'CAPTURED' AND "userId" IS NOT NULL;

-- CreateTable
CREATE TABLE "CheckoutOrder" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "grantCore" BOOLEAN NOT NULL DEFAULT false,
    "grantMusic" BOOLEAN NOT NULL DEFAULT false,
    "grantVideo" BOOLEAN NOT NULL DEFAULT false,
    "extraDevices" INTEGER NOT NULL DEFAULT 0,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "razorpayOrderId" TEXT,
    "status" "CheckoutOrderStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CheckoutOrder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CheckoutOrder_razorpayOrderId_key" ON "CheckoutOrder"("razorpayOrderId");
CREATE INDEX "CheckoutOrder_email_createdAt_idx" ON "CheckoutOrder"("email", "createdAt");
CREATE INDEX "CheckoutOrder_userId_createdAt_idx" ON "CheckoutOrder"("userId", "createdAt");
CREATE INDEX "CheckoutOrder_status_createdAt_idx" ON "CheckoutOrder"("status", "createdAt");
CREATE INDEX "Payment_checkoutOrderId_idx" ON "Payment"("checkoutOrderId");

ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_checkoutOrderId_fkey" FOREIGN KEY ("checkoutOrderId") REFERENCES "CheckoutOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "User" ADD CONSTRAINT "User_extra_devices_non_negative" CHECK ("extraDevices" >= 0);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_extra_devices_non_negative" CHECK ("extraDevices" >= 0);
ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_extra_devices_non_negative" CHECK ("extraDevices" >= 0);
ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_amount_non_negative" CHECK ("amount" >= 0);
