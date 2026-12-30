-- CreateTable
CREATE TABLE "RunnerAuthorization" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "deviceCodeHash" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "accessDays" INTEGER,
    "name" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "hardware" JSONB NOT NULL,
    "installationId" TEXT NOT NULL,
    "userId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RunnerAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RunnerAuthorization_requestId_key" ON "RunnerAuthorization"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "RunnerAuthorization_deviceCodeHash_key" ON "RunnerAuthorization"("deviceCodeHash");

-- CreateIndex
CREATE INDEX "RunnerAuthorization_userId_idx" ON "RunnerAuthorization"("userId");

-- CreateIndex
CREATE INDEX "RunnerAuthorization_expiresAt_idx" ON "RunnerAuthorization"("expiresAt");

-- AddForeignKey
ALTER TABLE "RunnerAuthorization" ADD CONSTRAINT "RunnerAuthorization_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
