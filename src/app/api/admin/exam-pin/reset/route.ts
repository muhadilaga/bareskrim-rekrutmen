import { NextResponse } from "next/server";
import { assertVerifiedAdmin } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";
import { resetExamPin } from "@/lib/exam-pin";
import { logAdminAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/exam-pin/reset
 * Reset PIN ujian kandidat (hash + counter + kunci dibersihkan).
 * Hanya admin terverifikasi (ADMIN_KEY + sesi staf Discord). Tercatat audit.
 * Body: { attendanceId } atau { username } (periode aktif).
 */
export async function POST(req: Request) {
  const admin = await assertVerifiedAdmin(req);
  if (!admin) {
    return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const attendanceId = typeof body.attendanceId === "string" ? body.attendanceId.trim() : "";
    const username = typeof body.username === "string" ? body.username.trim() : "";

    let attendance: { id: string; userId: string | null; periodId: string } | null = null;
    if (attendanceId) {
      attendance = await prisma.attendance.findUnique({
        where: { id: attendanceId },
        select: { id: true, userId: true, periodId: true },
      });
    } else if (username) {
      const user = await prisma.user.findFirst({
        where: { username: { equals: username, mode: "insensitive" }, deletedAt: null },
        select: { id: true },
      });
      const activePeriod = await prisma.examPeriod.findFirst({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      });
      if (user && activePeriod) {
        attendance = await prisma.attendance.findFirst({
          where: { userId: user.id, periodId: activePeriod.id, tahap: "AKADEMIK", deletedAt: null },
          select: { id: true, userId: true, periodId: true },
        });
      }
    } else {
      return NextResponse.json(
        { ok: false, message: "attendanceId atau username wajib diisi." },
        { status: 400 }
      );
    }

    if (!attendance) {
      return NextResponse.json({ ok: false, message: "Absensi tidak ditemukan." }, { status: 404 });
    }

    await resetExamPin(attendance.id);
    await logAdminAction({
      action: "EXAM_PIN_RESET",
      target: attendance.id,
      detail: {
        by: admin.discordUsername,
        userId: attendance.userId,
        periodId: attendance.periodId,
      },
    });

    return NextResponse.json({
      ok: true,
      message: "PIN ujian direset. Kandidat dapat menerbitkan PIN baru dari dashboard terverifikasi.",
    });
  } catch (error) {
    console.error("Exam PIN reset error:", error);
    return NextResponse.json({ ok: false, message: "Gagal mereset PIN ujian." }, { status: 500 });
  }
}
