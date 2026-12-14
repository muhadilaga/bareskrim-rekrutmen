// ============================================================
// Verifikasi Kepemilikan Akun Roblox — Fase 1 (K-1)
// ------------------------------------------------------------
// Dua jalur bukti kepemilikan:
//  A. Roblox OAuth OIDC (utama) — callback memanggil finalize di sini.
//  B. Bio-code (fallback) — kode sekali pakai ditempel casis di
//     deskripsi profil Roblox; server membaca profil publik.
// Hak (sesi portal, PIN ujian, role Discord) hanya diterbitkan
// setelah finalizeOwnershipVerification menandai user terverifikasi.
// ============================================================
import { createHmac, randomInt } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { CONFIG } from "@/lib/constants";
import { getPinPepper } from "@/lib/exam-pin";
import { getRobloxProfileDescription, resolveUserByUsername } from "@/lib/roblox";
import { assignDiscordRoleAndNickname, resolveDiscordMemberExact } from "@/lib/discord-api";
import { logStudentAction } from "@/lib/audit";

export const BIO_CODE_TTL_MS = 15 * 60_000;
export const BIO_CODE_MAX_ATTEMPTS = 5;
const BIO_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const BIO_CODE_PATTERN = /BRK-[A-Z2-9]{8}/g;

export type VerificationMethod = "ROBLOX_OIDC" | "ROBLOX_BIO_CODE" | "STAFF_MANUAL";

function hashBioCode(robloxId: bigint, code: string): string {
  return createHmac("sha256", getPinPepper())
    .update(`BIO:${robloxId.toString()}:${code.toUpperCase()}`)
    .digest("hex");
}

function generateBioCode(): string {
  let suffix = "";
  for (let i = 0; i < 8; i++) {
    suffix += BIO_CODE_ALPHABET[randomInt(0, BIO_CODE_ALPHABET.length)];
  }
  return `BRK-${suffix}`;
}

export interface FinalizeResult {
  discordBound: boolean;
  roleAssigned: boolean;
  roleError: string | null;
}

/**
 * Tandai user terverifikasi dan terbitkan hak yang tertunda:
 * - User.ownershipVerifiedAt + verificationMethod
 * - Attendance periode aktif: ownershipStatus -> VERIFIED
 * - Ikat Discord dari klaim absensi (resolusi eksak -> snowflake) bila belum terikat
 * - Pasang role Tahap Akademik bila roleEligible dan Discord terikat
 * Idempoten: panggilan ulang tidak mengubah verifiedAt pertama.
 */
export async function finalizeOwnershipVerification(params: {
  userId: string;
  method: VerificationMethod;
  /** Periode yang sudah divalidasi pemanggil (mis. Candidate Guard) —
   *  bila diisi, tidak ada query periode ulang. */
  periodId?: string;
}): Promise<FinalizeResult> {
  const user = await prisma.user.findUnique({ where: { id: params.userId } });
  if (!user) return { discordBound: false, roleAssigned: false, roleError: "User tidak ditemukan." };

  if (!user.ownershipVerifiedAt) {
    await prisma.user.update({
      where: { id: user.id },
      data: { ownershipVerifiedAt: new Date(), verificationMethod: params.method },
    });
  }

  const activePeriod = params.periodId
    ? { id: params.periodId }
    : await prisma.examPeriod.findFirst({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      });

  let attendance = null;
  if (activePeriod) {
    attendance = await prisma.attendance.findFirst({
      where: { userId: user.id, periodId: activePeriod.id, tahap: "AKADEMIK", deletedAt: null },
    });
    if (attendance && attendance.ownershipStatus !== "VERIFIED") {
      attendance = await prisma.attendance.update({
        where: { id: attendance.id },
        data: { ownershipStatus: "VERIFIED" },
      });
    }
  }

  // Ikat Discord: sumber klaim = Attendance.discordUserId (input casis saat
  // absen) atau User.discordUsername lama. Resolusi WAJIB eksak; simpan
  // snowflake. Ikatan yang sudah ada tidak ditimpa diam-diam.
  let discordBound = !!user.discordId;
  let boundUsername = user.discordUsername;
  const claim = attendance?.discordUserId?.trim() || user.discordUsername?.trim() || null;
  if (!discordBound && claim && CONFIG.discordBotToken && CONFIG.discordGuildId) {
    const resolved = await resolveDiscordMemberExact(claim).catch(() => null);
    if (resolved) {
      await prisma.user.update({
        where: { id: user.id },
        data: { discordId: resolved.id, discordUsername: resolved.username },
      });
      discordBound = true;
      boundUsername = resolved.username;
    }
  }

  let roleAssigned = false;
  let roleError: string | null = null;
  if (attendance?.roleEligible) {
    if (discordBound && boundUsername && CONFIG.discordBotToken && CONFIG.discordGuildId) {
      const result = await assignDiscordRoleAndNickname(
        boundUsername,
        "Tahap Akademik",
        `[CASIS] ${user.username}`
      );
      roleAssigned = result.ok;
      roleError = result.ok
        ? result.nicknameOk
          ? null
          : `Role berhasil, tapi nickname gagal diubah: ${result.nicknameMessage}`
        : result.message;
    } else if (!discordBound) {
      roleError =
        "Akun Discord belum terikat/teresolusi. Pastikan username Discord Anda benar dan sudah bergabung ke server Pusdik.";
    }
  }

  await logStudentAction({
    userId: user.id,
    action: "OWNERSHIP_VERIFIED",
    periodId: activePeriod?.id,
    detail: { method: params.method, discordBound, roleAssigned },
  }).catch(() => null);

  return { discordBound, roleAssigned, roleError };
}

// ------------------------------------------------------------
// Bio-code: terbitkan tantangan
// ------------------------------------------------------------
export async function issueBioCode(
  robloxUsername: string
): Promise<
  | { ok: true; code: string; expiresAt: Date; username: string }
  | { ok: false; message: string }
> {
  const info = await resolveUserByUsername(robloxUsername).catch(() => null);
  if (!info) {
    return { ok: false, message: "Username Roblox tidak ditemukan. Periksa kembali ejaan username Anda." };
  }
  const robloxId = BigInt(info.id);
  const now = new Date();

  // Tantangan lama yang belum terkonsumsi tidak berlaku lagi.
  await prisma.ownershipChallenge.updateMany({
    where: { robloxId, consumedAt: null },
    data: { consumedAt: now },
  });

  const code = generateBioCode();
  const expiresAt = new Date(now.getTime() + BIO_CODE_TTL_MS);
  const existingUser = await prisma.user.findUnique({
    where: { robloxId },
    select: { id: true },
  });
  await prisma.ownershipChallenge.create({
    data: {
      robloxId,
      userId: existingUser?.id ?? null,
      codeHash: hashBioCode(robloxId, code),
      expiresAt,
    },
  });

  return { ok: true, code, expiresAt, username: info.name };
}

// ------------------------------------------------------------
// Bio-code: periksa tantangan
// ------------------------------------------------------------
export async function checkBioCode(
  robloxUsername: string
): Promise<
  | { ok: true; userId: string; robloxId: number; username: string; finalize: FinalizeResult }
  | { ok: false; message: string }
> {
  const info = await resolveUserByUsername(robloxUsername).catch(() => null);
  if (!info) {
    return { ok: false, message: "Username Roblox tidak ditemukan. Periksa kembali ejaan username Anda." };
  }
  const robloxId = BigInt(info.id);
  const now = new Date();

  const challenge = await prisma.ownershipChallenge.findFirst({
    where: { robloxId, consumedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
  });
  if (!challenge) {
    return {
      ok: false,
      message: "Kode verifikasi tidak ditemukan atau sudah kedaluwarsa. Minta kode baru lalu tempel di bio Roblox Anda.",
    };
  }

  const attempts = challenge.attempts + 1;
  if (attempts > BIO_CODE_MAX_ATTEMPTS) {
    await prisma.ownershipChallenge.update({
      where: { id: challenge.id },
      data: { attempts, consumedAt: now },
    });
    return {
      ok: false,
      message: "Terlalu banyak percobaan. Minta kode verifikasi baru.",
    };
  }
  await prisma.ownershipChallenge.update({
    where: { id: challenge.id },
    data: { attempts },
  });

  const description = await getRobloxProfileDescription(info.id);
  if (description === null) {
    return {
      ok: false,
      message: "Profil Roblox tidak dapat dibaca saat ini (mungkin rate-limit). Coba lagi beberapa saat.",
    };
  }

  const candidates = description.toUpperCase().match(BIO_CODE_PATTERN) ?? [];
  const matched = candidates.some(
    (candidate) => hashBioCode(robloxId, candidate) === challenge.codeHash
  );
  if (!matched) {
    return {
      ok: false,
      message:
        "Kode belum ditemukan di bio Roblox Anda. Tempel kode persis seperti yang diberikan, simpan profil, lalu coba lagi.",
    };
  }

  await prisma.ownershipChallenge.update({
    where: { id: challenge.id },
    data: { consumedAt: now },
  });

  // Rekonsiliasi user dari robloxId API (bukan input mentah).
  const user = await prisma.user.upsert({
    where: { robloxId },
    update: { username: info.name, displayName: info.displayName },
    create: {
      robloxId,
      username: info.name,
      displayName: info.displayName,
    },
  });

  const finalize = await finalizeOwnershipVerification({
    userId: user.id,
    method: "ROBLOX_BIO_CODE",
  });

  return { ok: true, userId: user.id, robloxId: info.id, username: info.name, finalize };
}
