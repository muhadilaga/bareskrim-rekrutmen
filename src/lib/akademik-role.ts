// ============================================================
// Pemberian role Tahap Akademik — satu pintu idempoten.
// ------------------------------------------------------------
// Dipakai SEMUA jalur yang membuat casis layak role: absensi baru
// terverifikasi, revisi motivasi, finalize verifikasi kepemilikan,
// persetujuan admin, dan tombol "beri role lagi" (casis/admin).
// Hasil setiap percobaan dicatat di Attendance (roleAssignedAt /
// roleError / roleAttempts) agar kegagalan Discord terlihat staf
// dan bisa di-retry — tidak hilang diam-diam (P1/P2 investigasi).
// Hak hanya diterbitkan setelah kepemilikan terverifikasi (Fase 1).
// ============================================================
import { prisma } from "@/lib/prisma";
import {
  assignDiscordRoleAndNickname,
  getDiscordConfig,
  resolveDiscordMemberDetailed,
  type DiscordErrorKind,
} from "@/lib/discord-api";

export type AkademikRoleStatus =
  | "assigned"
  | "failed"
  | "not_eligible"
  | "pending_verification"
  | "not_found";

export interface EnsureAkademikRoleResult {
  status: AkademikRoleStatus;
  roleAssigned: boolean;
  roleError: string | null;
  roleAttempts: number;
  discordBound: boolean;
  errorKind?: DiscordErrorKind;
}

const PENDING_VERIFICATION_MESSAGE =
  "Menunggu verifikasi kepemilikan akun Roblox sebelum role Discord diterbitkan.";

async function recordRoleFailure(
  attendanceId: string,
  message: string,
  errorKind?: DiscordErrorKind,
  discordBound = false
): Promise<EnsureAkademikRoleResult> {
  const updated = await prisma.attendance.update({
    where: { id: attendanceId },
    data: { roleError: message, roleAttempts: { increment: 1 } },
    select: { roleAttempts: true },
  });
  return {
    status: "failed",
    roleAssigned: false,
    roleError: message,
    roleAttempts: updated.roleAttempts,
    discordBound,
    errorKind,
  };
}

/**
 * Pastikan role Tahap Akademik terpasang untuk absensi ini.
 * Idempoten: bila roleAssignedAt sudah terisi, langsung kembali
 * tanpa memanggil Discord lagi. Aman dipanggil berulang dari
 * jalur mana pun.
 */
export async function ensureAkademikRole(
  attendanceId: string
): Promise<EnsureAkademikRoleResult> {
  const attendance = await prisma.attendance.findUnique({
    where: { id: attendanceId },
    include: {
      user: {
        select: { id: true, username: true, discordId: true, discordUsername: true },
      },
    },
  });
  if (!attendance || attendance.deletedAt) {
    return {
      status: "not_found",
      roleAssigned: false,
      roleError: "Absensi tidak ditemukan.",
      roleAttempts: 0,
      discordBound: false,
    };
  }

  const discordBound = !!attendance.user?.discordId;

  if (!attendance.roleEligible) {
    return {
      status: "not_eligible",
      roleAssigned: false,
      roleError: null,
      roleAttempts: attendance.roleAttempts,
      discordBound,
    };
  }

  if (attendance.roleAssignedAt) {
    return {
      status: "assigned",
      roleAssigned: true,
      roleError: null,
      roleAttempts: attendance.roleAttempts,
      discordBound: true,
    };
  }

  // Fase 1: hak tidak diterbitkan sebelum kepemilikan terbukti.
  if (attendance.ownershipStatus !== "VERIFIED" || !attendance.user) {
    if (attendance.roleError !== PENDING_VERIFICATION_MESSAGE) {
      await prisma.attendance.update({
        where: { id: attendance.id },
        data: { roleError: PENDING_VERIFICATION_MESSAGE },
      });
    }
    return {
      status: "pending_verification",
      roleAssigned: false,
      roleError: PENDING_VERIFICATION_MESSAGE,
      roleAttempts: attendance.roleAttempts,
      discordBound,
    };
  }

  const user = attendance.user;
  const cfg = await getDiscordConfig();
  if (!cfg.token || !cfg.guildId) {
    return recordRoleFailure(
      attendance.id,
      "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).",
      "config",
      discordBound
    );
  }

  // Ikat Discord bila belum terikat: sumber klaim = input absensi atau
  // username lama. Resolusi WAJIB eksak; simpan snowflake.
  let boundId = user.discordId;
  let boundUsername = user.discordUsername;
  if (!boundId) {
    const claim = attendance.discordUserId?.trim() || user.discordUsername?.trim() || null;
    if (!claim) {
      return recordRoleFailure(
        attendance.id,
        "Username Discord belum diisi. Isi username Discord yang sudah bergabung ke server Pusdik.",
        "not_found",
        false
      );
    }
    const resolved = await resolveDiscordMemberDetailed(claim, cfg);
    if (!resolved.ok) {
      return recordRoleFailure(attendance.id, resolved.message, resolved.errorKind, false);
    }
    boundId = resolved.member.id;
    boundUsername = resolved.member.username;
    await prisma.user.update({
      where: { id: user.id },
      data: { discordId: boundId, discordUsername: boundUsername },
    });
  }

  const result = await assignDiscordRoleAndNickname(
    boundId,
    "Tahap Akademik",
    `[CASIS] ${user.username}`
  );

  if (!result.ok) {
    return recordRoleFailure(attendance.id, result.message, result.errorKind, true);
  }

  const updated = await prisma.attendance.update({
    where: { id: attendance.id },
    data: {
      roleAssignedAt: new Date(),
      roleError: result.nicknameOk
        ? null
        : `Role berhasil, tapi nickname gagal diubah: ${result.nicknameMessage}`,
      roleAttempts: { increment: 1 },
    },
    select: { roleAttempts: true },
  });

  return {
    status: "assigned",
    roleAssigned: true,
    roleError: result.nicknameOk
      ? null
      : `Role berhasil, tapi nickname gagal diubah: ${result.nicknameMessage}`,
    roleAttempts: updated.roleAttempts,
    discordBound: true,
  };
}

/** Status role untuk ditampilkan ke casis/staf dari baris absensi. */
export function akademikRoleStatus(attendance: {
  roleEligible: boolean;
  ownershipStatus: string;
  roleAssignedAt: Date | null;
  roleError: string | null;
}): AkademikRoleStatus {
  if (!attendance.roleEligible) return "not_eligible";
  if (attendance.roleAssignedAt) return "assigned";
  if (attendance.ownershipStatus !== "VERIFIED") return "pending_verification";
  return "failed";
}
