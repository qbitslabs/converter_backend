-- AlterTable
ALTER TABLE "Device" ADD COLUMN "macAddressHash" TEXT;

-- CreateIndex
CREATE INDEX "Device_userId_macAddressHash_idx" ON "Device"("userId", "macAddressHash");
