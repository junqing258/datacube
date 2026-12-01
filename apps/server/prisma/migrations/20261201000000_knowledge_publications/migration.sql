CREATE TABLE "KnowledgeVersion" (
    "spaceId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "digest" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("spaceId", "topic", "version"),
    CONSTRAINT "KnowledgeVersion_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "ActiveKnowledgeVersion" (
    "spaceId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    PRIMARY KEY ("spaceId", "topic"),
    CONSTRAINT "ActiveKnowledgeVersion_spaceId_topic_version_fkey" FOREIGN KEY ("spaceId", "topic", "version") REFERENCES "KnowledgeVersion" ("spaceId", "topic", "version") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ActiveKnowledgeVersion_spaceId_topic_version_key" ON "ActiveKnowledgeVersion"("spaceId", "topic", "version");

ALTER TABLE "QueryExecution" ADD COLUMN "knowledgeBinding" TEXT;
