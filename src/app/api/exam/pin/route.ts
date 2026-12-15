import { NextResponse } from "next/server";
import { getSessionUser, isOwnershipVerified } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { issueExamPin } from "@/lib/exam-pin";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";
import { logStudentAction } from "@/lib/audit";

export const dynamic = "force-dynamic";

const issueLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });

/**
 * GET /api/exam/pin — status PIN kandidat terautentikasi (tanpa PIN mentah).
 * POST /api/exam/pin — terbitkan PIN baru; PIN mentah dikembalikan SEKALI.
 * Keduanya mensyaratkan sesi terverifikasi + absensi VERIFIED + roleEligible.
 */
async function loadEligibleAttendance(userId: string) {
  const activePeriod = await prisma.examPeriod.findFirst({
    where: { isActive: true, deletedAt: null },
    select: { id: true, name: true, examEndTime: true },
  });
  if (!activePeriod) return { error: "Tidak ada periode seleksi yang sedang aktif.", status: 404 as const };
  const attendance = await prisma.attendance.findFirst({
    where: { userId, periodId: activePeriod.id, tahap: "AKADEMIK", deletedAt: null },
  });
  if (!attendance) {
    return { error: "Absensi Anda untuk periode ini tidak ditemukan.", status: 404 as const };
  }
  if (attendance.ownershipStatus !== "VERIFIED") {
    return {
      error: "Kepemilikan akun Roblox belum terverifikasi. Selesaikan verifikasi untuk menerima PIN ujian.",
      status: 403 as const,
    };
  }
  if (!attendance.roleEligible) {
    return {
      error: "Anda belum berhak mengikuti ujian. Pastikan evaluasi motivasi Anda telah disetujui instruktur.",
      status: 403 as const,
    };
  }
  return { activePeriod, attendance };
}

export async function GET(req: Request) {
  const user = await getSessionUser(req);
  if (!user || !isOwnershipVerified(user)) {
    return NextResponse.json(
      { ok: false, message: "Silakan verifikasi kepemilikan akun Roblox terlebih dahulu." },
      { status: 401 }
    );
  }
  const loaded = await loadEligibleAttendance(user.id);
  if ("error" in loaded) {
    return NextResponse.json({ ok: false, message: loaded.error }, { status: loaded.status });
  }
  const { attendance } = loaded;
  return NextResponse.json({
    ok: true,
    pinIssued: !!attendance.examPinHash,
    pinIssuedAt: attendance.examPinIssuedAt?.toISOString() ?? null,
    pinExpiresAt: attendance.examPinExpiresAt?.toISOString() ?? null,
    pinLocked:
      !!attendance.examPinLockedUntil && attendance.examPinLockedUntil.getTime() > Date.now(),
  });
}

export async function POST(req: Request) {
  const limited = issueLimiter.check(clientIp(req));
  if (!limited.ok) {
    return NextResponse.json(
      { ok: false, message: "Terlalu banyak percobaan. Coba lagi nanti." },
      { status: 429 }
    );
  }
  const user = await getSessionUser(req);
  if (!user || !isOwnershipVerified(user)) {
    return NextResponse.json(
      { ok: false, message: "Silakan verifikasi kepemilikan akun Roblox terlebih dahulu." },
      { status: 401 }
    );
  }
  const loaded = await loadEligibleAttendance(user.id);
  if ("error" in loaded) {
    return NextResponse.json({ ok: false, message: loaded.error }, { status: loaded.status });
  }
  const { activePeriod, attendance } = loaded;

  const { pin, expiresAt } = await issueExamPin({
    attendanceId: attendance.id,
    userId: user.id,
    periodId: activePeriod.id,
    examEndTime: activePeriod.examEndTime,
  });

  void logStudentAction({
    userId: user.id,
    action: "EXAM_PIN_ISSUED",
    periodId: activePeriod.id,
    detail: { expiresAt: expiresAt.toISOString() },
  });

  return NextResponse.json({
    ok: true,
    examPin: pin,
    expiresAt: expiresAt.toISOString(),
    message:
      "PIN ujian diterbitkan. Simpan PIN ini — PIN hanya ditampilkan sekali dan PIN lama tidak berlaku lagi.",
  });
}
