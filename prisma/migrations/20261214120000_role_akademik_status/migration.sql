-- Status pemberian role Discord Tahap Akademik (aditif, 14 Des 2026).
-- Menumpuk SETELAH 20261214000000_fase1_anti_impersonasi.
-- roleEligible sudah ada (kelayakan); kolom ini mencatat hasil percobaan:
-- roleAssignedAt terisi = role terkonfirmasi terpasang; roleError = alasan
-- kegagalan terakhir yang terbaca staf; roleAttempts = jumlah percobaan.
ALTER TABLE "Attendance" ADD COLUMN "roleAssignedAt" TIMESTAMP(3);
ALTER TABLE "Attendance" ADD COLUMN "roleError" TEXT;
ALTER TABLE "Attendance" ADD COLUMN "roleAttempts" INTEGER NOT NULL DEFAULT 0;
