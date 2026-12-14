import { NextResponse } from "next/server";
import { assertVerifiedAdmin } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";
import { ensureAkademikRole } from "@/lib/akademik-role";
import { logAdminAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/attendance/role/retry
 * Beri ulang role Tahap Akademik untuk casis yang layak tapi role-nya
 * gagal/belum terpasang. Hanya admin terverifikasi. Tercatat audit.
 * Body: { attendanceId } untuk satu casis, atau { all: true } untuk
 * semua absensi periode aktif yang roleEligible, VERIFIED, dan belum
 * roleAssignedAt (maks 100 per panggilan).
 */
export async function POST(req: Request) {
  const admin = await assertVerifiedAdmin(req);
  if (!admin) {
    return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const attendanceId = typeof body.attendanceId === "string" ? body.attendanceId.trim() : "";
    const all = body.all === true;

    if (attendanceId) {
      const attendance = await prisma.attendance.findUnique({
        where: { id: attendanceId },
        select: { id: true, userId: true, periodId: true },
      });
      if (!attendance) {
        return NextResponse.json({ ok: false, message: "Absensi tidak ditemukan." }, { status: 404 });
      }
      const result = await ensureAkademikRole(attendance.id);
      await logAdminAction({
        action: "ROLE_AKADEMIK_RETRY",
        target: attendance.id,
        detail: { by: admin.discordUsername, status: result.status, roleError: result.roleError },
      });
      return NextResponse.json({
        ok: true,
        message: result.roleAssigned
          ? "Role Tahap Akademik terpasang."
          : `Role belum terpasang: ${result.roleError ?? result.status}`,
        result,
      });
    }

    if (all) {
      const activePeriod = await prisma.examPeriod.findFirst({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      });
      if (!activePeriod) {
        return NextResponse.json({ ok: false, message: "Tidak ada periode aktif." }, { status: 404 });
      }
      const pending = await prisma.attendance.findMany({
        where: {
          periodId: activePeriod.id,
          tahap: "AKADEMIK",
          deletedAt: null,
          roleEligible: true,
          ownershipStatus: "VERIFIED",
          roleAssignedAt: null,
        },
        select: { id: true },
        take: 100,
        orderBy: { createdAt: "asc" },
      });

      let assigned = 0;
      let failed = 0;
      for (const row of pending) {
        const result = await ensureAkademikRole(row.id);
        if (result.roleAssigned) assigned++;
        else failed++;
      }

      await logAdminAction({
        action: "ROLE_AKADEMIK_RETRY_ALL",
        target: activePeriod.id,
        detail: { by: admin.discordUsername, processed: pending.length, assigned, failed },
      });

      return NextResponse.json({
        ok: true,
        message: `Selesai: ${assigned} role terpasang, ${failed} masih gagal dari ${pending.length} casis.`,
        processed: pending.length,
        assigned,
        failed,
      });
    }

    return NextResponse.json(
      { ok: false, message: "attendanceId atau all=true wajib diisi." },
      { status: 400 }
    );
  } catch (error) {
    console.error("Admin role retry error:", error);
    return NextResponse.json({ ok: false, message: "Gagal memberi ulang role." }, { status: 500 });
  }
}
