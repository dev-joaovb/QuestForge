ALTER TYPE "DocumentProcessingStatus" ADD VALUE IF NOT EXISTS 'PARTIAL';
ALTER TYPE "DocumentProcessingStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE "document_extraction_runs"
  ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1;

DROP INDEX IF EXISTS "document_extraction_runs_idempotency_key";
CREATE UNIQUE INDEX "document_extraction_runs_pdfDocumentId_profileId_profileVersion_extractorId_extractorVersion_sourceChecksumSha256_attempt_key" ON "document_extraction_runs"(
  "pdfDocumentId", "profileId", "profileVersion", "extractorId", "extractorVersion", "sourceChecksumSha256", "attempt"
);
