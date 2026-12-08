-- Per-customer device cap. Existing accounts keep the previous limit of 2.
ALTER TABLE "User" ADD COLUMN "maxDevices" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "User" ADD CONSTRAINT "User_max_devices_range" CHECK ("maxDevices" BETWEEN 1 AND 20);

-- Slots may go up to the same cap. The application still refuses a new device once the user's own limit is full.
ALTER TABLE "Device" DROP CONSTRAINT "Device_slot_range";
ALTER TABLE "Device" ADD CONSTRAINT "Device_slot_range" CHECK ("slot" IS NULL OR ("slot" >= 1 AND "slot" <= 20));
