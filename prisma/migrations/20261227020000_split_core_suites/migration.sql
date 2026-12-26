-- AlterTable
ALTER TABLE "User" ADD COLUMN "moduleImage" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "modulePdf" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "moduleDocument" BOOLEAN NOT NULL DEFAULT false;

-- Existing paid or Core licenses bought the original converter suites.
UPDATE "User"
SET "moduleCore" = true,
    "moduleImage" = true,
    "modulePdf" = true,
    "moduleDocument" = true
WHERE "moduleCore" = true OR "paymentDone" = true;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN "grantImage" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "grantPdf" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Payment" ADD COLUMN "grantDocument" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Payment"
SET "grantImage" = true,
    "grantPdf" = true,
    "grantDocument" = true
WHERE "grantCore" = true;

-- AlterTable
ALTER TABLE "CheckoutOrder" ADD COLUMN "grantImage" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CheckoutOrder" ADD COLUMN "grantPdf" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "CheckoutOrder" ADD COLUMN "grantDocument" BOOLEAN NOT NULL DEFAULT false;

UPDATE "CheckoutOrder"
SET "grantImage" = true,
    "grantPdf" = true,
    "grantDocument" = true
WHERE "grantCore" = true;
