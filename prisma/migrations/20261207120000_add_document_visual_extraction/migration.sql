CREATE TYPE "DocumentExtractionRunStatus" AS ENUM ('PROCESSING', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED');

CREATE TABLE "document_extraction_runs" (
  "id" TEXT NOT NULL,
  "pdfDocumentId" TEXT NOT NULL,
  "sourceChecksumSha256" TEXT NOT NULL,
  "profileId" TEXT NOT NULL,
  "profileVersion" TEXT NOT NULL,
  "extractorId" TEXT NOT NULL,
  "extractorVersion" TEXT NOT NULL,
  "status" "DocumentExtractionRunStatus" NOT NULL DEFAULT 'PROCESSING',
  "pageCount" INTEGER NOT NULL,
  "result" JSONB,
  "issueCount" INTEGER NOT NULL DEFAULT 0,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_extraction_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "document_visual_contexts" (
  "id" TEXT NOT NULL,
  "extractionRunId" TEXT NOT NULL,
  "sourceDocumentId" TEXT NOT NULL,
  "pageNumber" INTEGER NOT NULL,
  "regionId" TEXT NOT NULL,
  "boundingBoxX" DOUBLE PRECISION NOT NULL,
  "boundingBoxY" DOUBLE PRECISION NOT NULL,
  "boundingBoxWidth" DOUBLE PRECISION NOT NULL,
  "boundingBoxHeight" DOUBLE PRECISION NOT NULL,
  "title" TEXT,
  "content" JSONB NOT NULL,
  "sources" JSONB NOT NULL,
  "processingVersion" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_visual_contexts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "document_visual_assets" (
  "id" TEXT NOT NULL,
  "extractionRunId" TEXT NOT NULL,
  "pdfDocumentId" TEXT NOT NULL,
  "contextId" TEXT,
  "sourceDocumentId" TEXT NOT NULL,
  "pageNumber" INTEGER NOT NULL,
  "regionId" TEXT NOT NULL,
  "boundingBoxX" DOUBLE PRECISION NOT NULL,
  "boundingBoxY" DOUBLE PRECISION NOT NULL,
  "boundingBoxWidth" DOUBLE PRECISION NOT NULL,
  "boundingBoxHeight" DOUBLE PRECISION NOT NULL,
  "sourceToAssetTransform" JSONB,
  "type" TEXT NOT NULL,
  "extractionMethod" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "checksumSha256" TEXT NOT NULL,
  "processingVersion" TEXT NOT NULL,
  "storageBucket" TEXT NOT NULL,
  "objectKey" TEXT NOT NULL,
  "caption" TEXT,
  "textRepresentation" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_visual_assets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_extraction_runs_idempotency_key" ON "document_extraction_runs"(
  "pdfDocumentId", "profileId", "profileVersion", "extractorId", "extractorVersion", "sourceChecksumSha256"
);
CREATE INDEX "document_extraction_runs_pdfDocumentId_createdAt_idx" ON "document_extraction_runs"("pdfDocumentId", "createdAt");
CREATE INDEX "document_extraction_runs_status_startedAt_idx" ON "document_extraction_runs"("status", "startedAt");
CREATE UNIQUE INDEX "document_visual_contexts_run_source_region_key" ON "document_visual_contexts"("extractionRunId", "sourceDocumentId", "pageNumber", "regionId");
CREATE INDEX "document_visual_contexts_sourceDocumentId_pageNumber_idx" ON "document_visual_contexts"("sourceDocumentId", "pageNumber");
CREATE UNIQUE INDEX "document_visual_assets_objectKey_key" ON "document_visual_assets"("objectKey");
CREATE UNIQUE INDEX "document_visual_assets_idempotency_key" ON "document_visual_assets"("extractionRunId", "pageNumber", "regionId", "checksumSha256");
CREATE INDEX "document_visual_assets_pdfDocumentId_pageNumber_idx" ON "document_visual_assets"("pdfDocumentId", "pageNumber");
CREATE INDEX "document_visual_assets_contextId_idx" ON "document_visual_assets"("contextId");

ALTER TABLE "document_extraction_runs" ADD CONSTRAINT "document_extraction_runs_pdfDocumentId_fkey"
  FOREIGN KEY ("pdfDocumentId") REFERENCES "pdf_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_visual_contexts" ADD CONSTRAINT "document_visual_contexts_extractionRunId_fkey"
  FOREIGN KEY ("extractionRunId") REFERENCES "document_extraction_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_visual_assets" ADD CONSTRAINT "document_visual_assets_extractionRunId_fkey"
  FOREIGN KEY ("extractionRunId") REFERENCES "document_extraction_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_visual_assets" ADD CONSTRAINT "document_visual_assets_pdfDocumentId_fkey"
  FOREIGN KEY ("pdfDocumentId") REFERENCES "pdf_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_visual_assets" ADD CONSTRAINT "document_visual_assets_contextId_fkey"
  FOREIGN KEY ("contextId") REFERENCES "document_visual_contexts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
