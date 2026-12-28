-- Optional backup email for license sign-in. Existing users stay without one.
ALTER TABLE "User" ADD COLUMN "backupEmail" TEXT;
CREATE UNIQUE INDEX "User_backupEmail_key" ON "User"("backupEmail");
