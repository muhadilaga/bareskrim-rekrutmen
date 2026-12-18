// ============================================================
// REPAIR SKEMA DARURAT — insiden P2022 absensi (17–18 Des 2026)
// ------------------------------------------------------------
// Database produksi (Supabase hbucvppcbdotnhlzwasi) kehilangan
// objek migrasi Desember 2026 — terbukti dari log runtime
// 18 Des 2026: `prisma.user.findFirst()` melempar P2022
// "The column `User.ownershipVerifiedAt` does not exist".
// Perbaikan 17 Des malam masuk ke proyek Supabase yang salah
// (fbaruxhukashpsvtbdic), dan akses dashboard proyek yang benar
// terhalang verifikasi Google akun Bareskrim.
//
// Modul ini menjalankan DDL idempoten (ADD COLUMN / CREATE
// TABLE / CREATE INDEX IF NOT EXISTS) untuk persis objek dua
// migrasi Desember — 20261214000000_fase1_anti_impersonasi dan
// 20261214120000_role_akademik_status — melalui koneksi
// DATABASE_URL aplikasi sendiri. Aman dijalankan berulang:
// objek yang sudah ada dilewati.
//
// Pengecualian sadar terhadap kontrak TASK 03G (Prisma Migrate
// penulis skema tunggal, tanpa DDL runtime): endpoint ini
// HANYA untuk menutup insiden ini, digerbang admin key +
// frasa konfirmasi, dan WAJIB dihapus pada commit berikutnya
// setelah jalur absensi terbukti pulih. Tidak ada DDL lain di
// luar daftar di bawah yang boleh ditambahkan ke modul ini.
// ============================================================

import { createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";

/** Frasa konfirmasi wajib pada body POST — mencegah pemanggilan tak sengaja. */
export const SCHEMA_REPAIR_CONFIRM = "REPAIR_FASE1_SCHEMA";

/**
 * SHA-256 token repair satu kali (18 Des 2026): agen menjalankan
 * curl repair atas perintah user tanpa admin key user. Token
 * mentah tidak pernah masuk repo/chat/log — hanya hash ini.
 * Endpoint + hash ini dihapus pada commit cleanup sesudah
 * repair terbukti, sehingga token mati bersama endpoint-nya.
 */
export const REPAIR_TOKEN_SHA256 =
  "2298359e012eba0226ae6e93090ac8eb6a83c522e57435fe5f4cab47d5d5e4c4";

/** True bila header x-repair-token cocok dengan hash tertanam. */
export function isRepairTokenValid(token: string | null | undefined): boolean {
  if (!token) return false;
  const digest = createHash("sha256").update(token).digest();
  const expected = Buffer.from(REPAIR_TOKEN_SHA256, "hex");
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

/**
 * Statement DDL idempoten, satu per satu (pooler transaksi
 * Supavisor tidak menerima multi-statement). Urutan mengikuti
 * migrasi aslinya.
 */
export const SCHEMA_REPAIR_STATEMENTS: readonly string[] = [
  // 20261214000000 — User
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "discordId" TEXT`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "ownershipVerifiedAt" TIMESTAMP(3)`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "sessionVersion" INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "verificationMethod" TEXT`,
  // 20261214000000 — Attendance
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "examPinAttempts" INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "examPinExpiresAt" TIMESTAMP(3)`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "examPinHash" TEXT`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "examPinIssuedAt" TIMESTAMP(3)`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "examPinLockedUntil" TIMESTAMP(3)`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "ownershipStatus" TEXT NOT NULL DEFAULT 'PENDING'`,
  // 20261214120000 — status role akademik
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "roleAssignedAt" TIMESTAMP(3)`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "roleError" TEXT`,
  `ALTER TABLE "Attendance" ADD COLUMN IF NOT EXISTS "roleAttempts" INTEGER NOT NULL DEFAULT 0`,
  // 20261214000000 — tabel OwnershipChallenge
  `CREATE TABLE IF NOT EXISTS "OwnershipChallenge" (
    "id" TEXT NOT NULL,
    "robloxId" BIGINT NOT NULL,
    "userId" TEXT,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OwnershipChallenge_pkey" PRIMARY KEY ("id")
  )`,
  `CREATE INDEX IF NOT EXISTS "OwnershipChallenge_robloxId_idx" ON "OwnershipChallenge"("robloxId")`,
  `CREATE INDEX IF NOT EXISTS "OwnershipChallenge_expiresAt_idx" ON "OwnershipChallenge"("expiresAt")`,
  `CREATE INDEX IF NOT EXISTS "OwnershipChallenge_userId_idx" ON "OwnershipChallenge"("userId")`,
  `DO $$
   BEGIN
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'OwnershipChallenge_userId_fkey'
     ) THEN
       ALTER TABLE "OwnershipChallenge"
         ADD CONSTRAINT "OwnershipChallenge_userId_fkey"
         FOREIGN KEY ("userId") REFERENCES "User"("id")
         ON DELETE SET NULL ON UPDATE CASCADE;
     END IF;
   END $$`,
];

/** Kolom yang wajib ada sesudah repair (untuk laporan drift). */
export const EXPECTED_COLUMNS: Record<string, readonly string[]> = {
  User: ["discordId", "ownershipVerifiedAt", "sessionVersion", "verificationMethod"],
  Attendance: [
    "examPinAttempts",
    "examPinExpiresAt",
    "examPinHash",
    "examPinIssuedAt",
    "examPinLockedUntil",
    "ownershipStatus",
    "roleAssignedAt",
    "roleError",
    "roleAttempts",
  ],
  OwnershipChallenge: [
    "id",
    "robloxId",
    "userId",
    "codeHash",
    "expiresAt",
    "attempts",
    "consumedAt",
    "createdAt",
  ],
};

export const EXPECTED_INDEXES: readonly string[] = [
  "OwnershipChallenge_robloxId_idx",
  "OwnershipChallenge_expiresAt_idx",
  "OwnershipChallenge_userId_idx",
];

export type SchemaRepairReport = {
  /** "Tabel.kolom" / nama index yang belum ada (kosong = lengkap). */
  missing: string[];
  /** Jumlah baris User/Attendance — bukti database yang disentuh adalah produksi. */
  counts: { users: number; attendances: number };
};

/** Laporan drift read-only untuk objek migrasi Desember. */
export async function schemaRepairReport(): Promise<SchemaRepairReport> {
  const cols = await prisma.$queryRawUnsafe<
    Array<{ table_name: string; column_name: string }>
  >(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`
  );
  const have = new Set(cols.map((c) => `${c.table_name}.${c.column_name}`));
  const missing: string[] = [];
  for (const [table, columns] of Object.entries(EXPECTED_COLUMNS)) {
    for (const column of columns) {
      if (!have.has(`${table}.${column}`)) missing.push(`${table}.${column}`);
    }
  }

  const idx = await prisma.$queryRawUnsafe<Array<{ indexname: string }>>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
  );
  const haveIdx = new Set(idx.map((i) => i.indexname));
  for (const name of EXPECTED_INDEXES) {
    if (!haveIdx.has(name)) missing.push(`index:${name}`);
  }

  const fk = await prisma.$queryRawUnsafe<Array<{ conname: string }>>(
    `SELECT conname FROM pg_constraint WHERE conname = 'OwnershipChallenge_userId_fkey'`
  );
  if (fk.length === 0) missing.push("fk:OwnershipChallenge_userId_fkey");

  const counts = await prisma.$queryRawUnsafe<
    Array<{ users: bigint; attendances: bigint }>
  >(
    `SELECT (SELECT COUNT(*) FROM "User") AS users,
            (SELECT COUNT(*) FROM "Attendance") AS attendances`
  );
  return {
    missing,
    counts: {
      users: Number(counts[0]?.users ?? 0),
      attendances: Number(counts[0]?.attendances ?? 0),
    },
  };
}

/**
 * Jalankan seluruh statement repair berurutan, lalu laporkan
 * drift sesudahnya. Melempar pada statement pertama yang gagal
 * agar kegagalan terlihat persis, bukan tertutup sebagian.
 */
export async function runSchemaRepair(): Promise<{
  executed: number;
  before: SchemaRepairReport;
  after: SchemaRepairReport;
}> {
  const before = await schemaRepairReport();
  let executed = 0;
  for (const statement of SCHEMA_REPAIR_STATEMENTS) {
    await prisma.$executeRawUnsafe(statement);
    executed += 1;
  }
  const after = await schemaRepairReport();
  return { executed, before, after };
}
