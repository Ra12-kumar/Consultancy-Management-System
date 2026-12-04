-- Enquiry history stays append-only, with one documented exception: when a student's data is deleted at their
-- request, their own words in the history are replaced (UPDATE only, never DELETE). The application switches this on
-- for one transaction with SET LOCAL app.privacy_redaction = 'on'; audit records never allow it.
CREATE OR REPLACE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'enquiry_events' AND current_setting('app.privacy_redaction', true) = 'on' THEN
    RETURN NEW;
  END IF;
  -- The default error code (P0001) keeps this message intact through Prisma.
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END
$$;

-- Import jobs: newest first, and at most one running import across all servers (the MongoDB schema had both).
CREATE INDEX "import_recent" ON "college_import_jobs" ("createdAt" DESC);
CREATE UNIQUE INDEX "import_single_runner" ON "college_import_jobs" ("lock") WHERE "lock" IS NOT NULL;
