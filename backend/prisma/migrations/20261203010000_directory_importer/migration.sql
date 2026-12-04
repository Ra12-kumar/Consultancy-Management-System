-- The directory importer that supplied a college, and the importer of each import job (used to spot records that a
-- later full snapshot no longer lists). Both fields existed in the MongoDB schema.
ALTER TABLE "colleges" ADD COLUMN "sourceImporter" VARCHAR(60) NOT NULL DEFAULT '';
DROP INDEX "college_source_freshness";
CREATE INDEX "college_source_freshness" ON "colleges"("sourceImporter", "sourceLastSeenAt");
ALTER TABLE "college_import_jobs" ADD COLUMN "importer" VARCHAR(60) NOT NULL DEFAULT '';
