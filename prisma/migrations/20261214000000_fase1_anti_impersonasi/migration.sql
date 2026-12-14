-- AlterTable
ALTER TABLE "User" ADD COLUMN     "discordId" TEXT,
ADD COLUMN     "ownershipVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "sessionVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "verificationMethod" TEXT;

-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN     "examPinAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "examPinExpiresAt" TIMESTAMP(3),
ADD COLUMN     "examPinHash" TEXT,
ADD COLUMN     "examPinIssuedAt" TIMESTAMP(3),
ADD COLUMN     "examPinLockedUntil" TIMESTAMP(3),
ADD COLUMN     "ownershipStatus" TEXT NOT NULL DEFAULT 'PENDING';

-- CreateTable
CREATE TABLE "OwnershipChallenge" (
    "id" TEXT NOT NULL,
    "robloxId" BIGINT NOT NULL,
    "userId" TEXT,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OwnershipChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OwnershipChallenge_robloxId_idx" ON "OwnershipChallenge"("robloxId");

-- CreateIndex
CREATE INDEX "OwnershipChallenge_expiresAt_idx" ON "OwnershipChallenge"("expiresAt");

-- CreateIndex
CREATE INDEX "OwnershipChallenge_userId_idx" ON "OwnershipChallenge"("userId");

-- AddForeignKey
ALTER TABLE "OwnershipChallenge" ADD CONSTRAINT "OwnershipChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

