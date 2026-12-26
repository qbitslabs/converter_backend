-- New licenses include one device. Existing accounts keep their current limit.
ALTER TABLE "User" ALTER COLUMN "maxDevices" SET DEFAULT 1;
