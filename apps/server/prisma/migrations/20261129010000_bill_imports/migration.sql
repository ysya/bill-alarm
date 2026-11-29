CREATE TABLE "bill_imports" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "bankId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceEmailId" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "version" INTEGER NOT NULL DEFAULT 1,
    "warning" TEXT,
    "subject" TEXT,
    "receivedAt" DATETIME,
    "parsed" TEXT,
    "existing" TEXT,
    "parseSource" TEXT,
    "pdf" BLOB,
    "pdfHash" TEXT,
    "billId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bill_imports_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "banks" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "bill_imports_bankId_sourceKey_key" ON "bill_imports"("bankId", "sourceKey");
CREATE INDEX "bill_imports_status_bankId_idx" ON "bill_imports"("status", "bankId");
