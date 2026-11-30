-- AlterTable
ALTER TABLE "AuditEvent" ADD COLUMN "errorCode" TEXT;
ALTER TABLE "AuditEvent" ADD COLUMN "requestId" TEXT;

-- AlterTable
ALTER TABLE "QueryExecution" ADD COLUMN "acceptedDisplayKind" TEXT;
ALTER TABLE "QueryExecution" ADD COLUMN "acceptedExecutionRevision" INTEGER;
ALTER TABLE "QueryExecution" ADD COLUMN "claimToken" TEXT;
ALTER TABLE "QueryExecution" ADD COLUMN "deadlineAt" DATETIME;

-- CreateTable
CREATE TABLE "RunChartIdempotency" (
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "apiKeyId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "executionId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,

    PRIMARY KEY ("spaceId", "userId", "apiKeyId", "key"),
    CONSTRAINT "RunChartIdempotency_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "SpaceMember" ("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RunChartIdempotency_spaceId_userId_apiKeyId_fkey" FOREIGN KEY ("spaceId", "userId", "apiKeyId") REFERENCES "ApiKey" ("spaceId", "userId", "id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RunChartIdempotency_spaceId_executionId_fkey" FOREIGN KEY ("spaceId", "executionId") REFERENCES "QueryExecution" ("spaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DatasetMappingVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "spaceId" TEXT NOT NULL,
    "datasetId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "connectionId" TEXT NOT NULL,
    "connectionKind" TEXT NOT NULL,
    "objectKind" TEXT NOT NULL,
    "objectParts" TEXT NOT NULL,
    "fieldMap" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "viewDefinitionFingerprint" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DatasetMappingVersion_spaceId_datasetId_fkey" FOREIGN KEY ("spaceId", "datasetId") REFERENCES "Dataset" ("spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ViewDependency" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "spaceId" TEXT NOT NULL,
    "viewMappingVersionId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "outputFieldId" TEXT,
    "baseMappingVersionId" TEXT NOT NULL,
    "baseFieldId" TEXT NOT NULL,
    CONSTRAINT "ViewDependency_viewMappingVersionId_fkey" FOREIGN KEY ("viewMappingVersionId") REFERENCES "DatasetMappingVersion" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ViewDependency_baseMappingVersionId_fkey" FOREIGN KEY ("baseMappingVersionId") REFERENCES "DatasetMappingVersion" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Chart" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "spaceId" TEXT NOT NULL,
    "queryId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "origin" TEXT NOT NULL DEFAULT 'web',
    "name" TEXT NOT NULL,
    "display" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "executionRevision" INTEGER NOT NULL DEFAULT 1,
    "archivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Chart_spaceId_queryId_fkey" FOREIGN KEY ("spaceId", "queryId") REFERENCES "QueryDefinition" ("spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Chart_spaceId_createdById_fkey" FOREIGN KEY ("spaceId", "createdById") REFERENCES "SpaceMember" ("spaceId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Chart" ("archivedAt", "createdAt", "createdById", "display", "id", "name", "origin", "queryId", "spaceId", "updatedAt") SELECT "archivedAt", "createdAt", "createdById", "display", "id", "name", "origin", "queryId", "spaceId", "updatedAt" FROM "Chart";
DROP TABLE "Chart";
ALTER TABLE "new_Chart" RENAME TO "Chart";
CREATE INDEX "Chart_spaceId_queryId_idx" ON "Chart"("spaceId", "queryId");
CREATE INDEX "Chart_spaceId_createdById_idx" ON "Chart"("spaceId", "createdById");
CREATE INDEX "Chart_spaceId_archivedAt_updatedAt_idx" ON "Chart"("spaceId", "archivedAt", "updatedAt");
CREATE UNIQUE INDEX "Chart_spaceId_id_key" ON "Chart"("spaceId", "id");
CREATE TABLE "new_Dataset" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "spaceId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "grain" TEXT NOT NULL,
    "owner" TEXT,
    "kind" TEXT NOT NULL,
    "contract" TEXT NOT NULL,
    "timeFieldKey" TEXT,
    "disabledAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "activeMappingVersionId" TEXT,
    CONSTRAINT "Dataset_spaceId_connectionId_fkey" FOREIGN KEY ("spaceId", "connectionId") REFERENCES "DataConnection" ("spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Dataset_spaceId_id_activeMappingVersionId_fkey" FOREIGN KEY ("spaceId", "id", "activeMappingVersionId") REFERENCES "DatasetMappingVersion" ("spaceId", "datasetId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Dataset" ("connectionId", "contract", "createdAt", "description", "disabledAt", "grain", "id", "key", "kind", "name", "owner", "spaceId", "timeFieldKey", "updatedAt") SELECT "connectionId", "contract", "createdAt", "description", "disabledAt", "grain", "id", "key", "kind", "name", "owner", "spaceId", "timeFieldKey", "updatedAt" FROM "Dataset";
DROP TABLE "Dataset";
ALTER TABLE "new_Dataset" RENAME TO "Dataset";
CREATE UNIQUE INDEX "Dataset_spaceId_id_key" ON "Dataset"("spaceId", "id");
CREATE UNIQUE INDEX "Dataset_spaceId_connectionId_id_key" ON "Dataset"("spaceId", "connectionId", "id");
CREATE UNIQUE INDEX "Dataset_spaceId_connectionId_key_key" ON "Dataset"("spaceId", "connectionId", "key");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "RunChartIdempotency_expiresAt_idx" ON "RunChartIdempotency"("expiresAt");

-- CreateIndex
CREATE INDEX "DatasetMappingVersion_spaceId_datasetId_idx" ON "DatasetMappingVersion"("spaceId", "datasetId");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetMappingVersion_spaceId_datasetId_id_key" ON "DatasetMappingVersion"("spaceId", "datasetId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "DatasetMappingVersion_spaceId_datasetId_version_key" ON "DatasetMappingVersion"("spaceId", "datasetId", "version");

-- CreateIndex
CREATE INDEX "ViewDependency_viewMappingVersionId_idx" ON "ViewDependency"("viewMappingVersionId");

-- CreateIndex
CREATE INDEX "ViewDependency_baseMappingVersionId_idx" ON "ViewDependency"("baseMappingVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "QueryExecution_claimToken_key" ON "QueryExecution"("claimToken");

-- CreateIndex
CREATE INDEX "QueryExecution_status_deadlineAt_idx" ON "QueryExecution"("status", "deadlineAt");

