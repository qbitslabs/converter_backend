ALTER TABLE "User" DROP CONSTRAINT "User_type_specific_fields";
ALTER TABLE "User" ADD CONSTRAINT "User_type_specific_fields" CHECK (
  ("userType" = 'STUDENT' AND "educationLevel" IS NOT NULL AND "profession" IS NULL)
  OR ("userType" = 'EMPLOYEE' AND "educationLevel" IS NULL AND "profession" IS NOT NULL AND length(btrim("profession")) > 0)
  OR ("userType" = 'BUSINESS' AND "educationLevel" IS NULL AND "profession" IS NULL)
);
