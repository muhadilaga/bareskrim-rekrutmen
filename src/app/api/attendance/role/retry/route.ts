import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { userSubmitLimiter } from "@/lib/rate-limit";
import { ensureAkademikRole } from "@/lib/akademik-role";
import { logStudentAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * POST /api/attendance/role/retry
 * Casis terverifikasi meminta pemberian ulang role Tahap Akademik untuk
 * absensinya sendiri (mis. setelah bergabung ke server Discord).
 * Rate-limited per user; hasil tercatat di Attendance.
 */
export async function POST(req: Request) {
  try {
    const sessionUser = await getSessionUser(req);
    if (!sessionUser) {
      return NextResponse.json(
        { ok: false, message: "Verifikasi kepemilikan akun Roblox Anda terlebih dahulu." },
        { status: 401 }
      );
    }

    const limited = userSubmitLimiter.check(`role-retry:${sessionUser.id}`);
    if (!limited.ok) {
      return NextResponse.json(
        { ok: false, message: `Terlalu banyak percobaan. Coba lagi dalam ${limited.retryAfterSeconds} detik.` },
        { status: 429 }
      );
    }

    const activePeriod = await prisma.examPeriod.findFirst({
      where: { isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!activePeriod) {
      return NextResponse.json({ ok: false, message: "Tidak ada periode aktif." }, { status: 404 });
    }

    const attendance = await prisma.attendance.findFirst({
      where: {
        userId: sessionUser.id,
        periodId: activePeriod.id,
        tahap: "AKADEMIK",
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!attendance) {
      return NextResponse.json({ ok: false, message: "Absensi tidak ditemukan." }, { status: 404 });
    }

    const result = await ensureAkademikRole(attendance.id);

    await logStudentAction({
      userId: sessionUser.id,
      action: "ROLE_AKADEMIK_RETRY",
      periodId: activePeriod.id,
      detail: { status: result.status, roleError: result.roleError },
    }).catch(() => null);

    return NextResponse.json({
      ok: true,
      message: result.roleAssigned
        ? "Role Tahap Akademik terpasang di Discord Anda."
        : result.status === "not_eligible"
          ? "Motivasi Anda masih dalam peninjauan instruktur. Role diterbitkan setelah disetujui."
          : `Role belum terpasang: ${result.roleError ?? "gagal diproses"}`,
      roleAssigned: result.roleAssigned,
      roleError: result.roleError,
      roleStatus: result.status,
      roleAttempts: result.roleAttempts,
    });
  } catch (error) {
    console.error("Attendance role retry error:", error);
    return NextResponse.json({ ok: false, message: "Gagal memproses pemberian role." }, { status: 500 });
  }
}
