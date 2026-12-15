// ============================================================
// PIN Ujian — Fase 1 (M-5)
// ------------------------------------------------------------
// PIN acak 6 digit per kandidat+periode, diterbitkan HANYA setelah
// kepemilikan akun Roblox terverifikasi dan kandidat roleEligible.
// DB hanya menyimpan hash HMAC-SHA256(PIN_PEPPER, "{userId}:{periodId}:{pin}").
// PIN mentah ditampilkan sekali saat diterbitkan dan tidak pernah disimpan.
// Verifikasi: perbandingan constant-time + counter percobaan di DB
// (bersama antar-instance); 5 kali salah -> kunci 15 menit.
// PIN deterministik lama (generateCandidateExamPin) sudah dihapus.
// ============================================================
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getJwtSecret } from "@/lib/constants";

export const EXAM_PIN_MAX_ATTEMPTS = 5;
export const EXAM_PIN_LOCK_MS = 15 * 60_000;

/**
 * Pepper PIN dari PIN_PEPPER. Bila belum diatur, diturunkan dari JWT_SECRET
 * dengan label berbeda (rotasi JWT tetap mengubah pepper turunan — PIN_PEPPER
 * terpisah disarankan agar rotasi JWT tidak mengubah PIN). Fail-closed:
 * getJwtSecret melempar error bila JWT_SECRET tidak valid.
 */
export function getPinPepper(): string {
  const explicit = (process.env.PIN_PEPPER ?? "").trim();
  if (explicit.length >= 16) return explicit;
  return createHmac("sha256", getJwtSecret()).update("PIN_PEPPER_DERIVE_V1").digest("hex");
}

export function hashExamPin(userId: string, periodId: string, pin: string): string {
  return createHmac("sha256", getPinPepper())
    .update(`${userId}:${periodId}:${pin}`)
    .digest("hex");
}

/** Perbandingan hash constant-time (kedua sisi selalu 64 hex char). */
export function pinHashMatches(expectedHash: string, candidateHash: string): boolean {
  const a = Buffer.from(expectedHash, "utf8");
  const b = Buffer.from(candidateHash, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** PIN acak kriptografis 6 digit (100000-999999). */
export function generateRandomExamPin(): string {
  return String(randomInt(100000, 1000000));
}

export interface PinAttemptState {
  examPinHash: string | null;
  examPinExpiresAt: Date | null;
  examPinAttempts: number;
  examPinLockedUntil: Date | null;
}

export type PinVerifyOutcome =
  | { ok: true }
  | { ok: false; reason: "NOT_ISSUED" | "EXPIRED" | "LOCKED" | "WRONG_PIN"; lockedUntil?: Date };

/**
 * Evaluasi murni satu percobaan PIN terhadap state tersimpan.
 * Mengembalikan outcome + state berikutnya yang harus ditulis ke DB.
 * Dipisah dari DB agar bisa diuji unit tanpa database.
 */
export function evaluatePinAttempt(
  state: PinAttemptState,
  candidateHash: string,
  now: Date
): { outcome: PinVerifyOutcome; next: PinAttemptState } {
  if (!state.examPinHash) {
    return { outcome: { ok: false, reason: "NOT_ISSUED" }, next: state };
  }
  if (state.examPinLockedUntil && state.examPinLockedUntil.getTime() > now.getTime()) {
    return {
      outcome: { ok: false, reason: "LOCKED", lockedUntil: state.examPinLockedUntil },
      next: state,
    };
  }
  if (state.examPinExpiresAt && state.examPinExpiresAt.getTime() <= now.getTime()) {
    return { outcome: { ok: false, reason: "EXPIRED" }, next: state };
  }
  if (pinHashMatches(state.examPinHash, candidateHash)) {
    return {
      outcome: { ok: true },
      next: { ...state, examPinAttempts: 0, examPinLockedUntil: null },
    };
  }
  const attempts = state.examPinAttempts + 1;
  const lockedUntil =
    attempts >= EXAM_PIN_MAX_ATTEMPTS ? new Date(now.getTime() + EXAM_PIN_LOCK_MS) : null;
  return {
    outcome: lockedUntil
      ? { ok: false, reason: "LOCKED", lockedUntil }
      : { ok: false, reason: "WRONG_PIN" },
    next: {
      ...state,
      examPinAttempts: lockedUntil ? 0 : attempts,
      examPinLockedUntil: lockedUntil,
    },
  };
}

/**
 * Terbitkan PIN baru untuk absensi (menggantikan PIN lama bila ada).
 * Mengembalikan PIN mentah SEKALI — pemanggil wajib menampilkannya ke
 * kandidat terverifikasi dan tidak menyimpannya di mana pun.
 */
export async function issueExamPin(params: {
  attendanceId: string;
  userId: string;
  periodId: string;
  examEndTime?: Date | null;
}): Promise<{ pin: string; expiresAt: Date }> {
  const pin = generateRandomExamPin();
  const now = new Date();
  const expiresAt =
    params.examEndTime && params.examEndTime.getTime() > now.getTime()
      ? params.examEndTime
      : new Date(now.getTime() + 7 * 24 * 60 * 60_000);
  await prisma.attendance.update({
    where: { id: params.attendanceId },
    data: {
      examPinHash: hashExamPin(params.userId, params.periodId, pin),
      examPinIssuedAt: now,
      examPinExpiresAt: expiresAt,
      examPinAttempts: 0,
      examPinLockedUntil: null,
    },
  });
  return { pin, expiresAt };
}

/**
 * Verifikasi PIN terhadap DB (counter + lockout persisten antar-instance).
 * State ditulis kembali hanya bila berubah (percobaan salah / reset counter).
 */
export async function verifyExamPin(params: {
  attendanceId: string;
  userId: string;
  periodId: string;
  pin: string;
}): Promise<PinVerifyOutcome> {
  const attendance = await prisma.attendance.findUnique({
    where: { id: params.attendanceId },
    select: {
      examPinHash: true,
      examPinExpiresAt: true,
      examPinAttempts: true,
      examPinLockedUntil: true,
    },
  });
  if (!attendance) return { ok: false, reason: "NOT_ISSUED" };

  const candidateHash = hashExamPin(params.userId, params.periodId, params.pin);
  const { outcome, next } = evaluatePinAttempt(attendance, candidateHash, new Date());

  const changed =
    next.examPinAttempts !== attendance.examPinAttempts ||
    (next.examPinLockedUntil?.getTime() ?? null) !==
      (attendance.examPinLockedUntil?.getTime() ?? null);
  if (changed) {
    await prisma.attendance.update({
      where: { id: params.attendanceId },
      data: {
        examPinAttempts: next.examPinAttempts,
        examPinLockedUntil: next.examPinLockedUntil,
      },
    });
  }
  return outcome;
}

/** Reset PIN oleh admin terverifikasi: hash + counter + kunci dibersihkan. */
export async function resetExamPin(attendanceId: string): Promise<void> {
  await prisma.attendance.update({
    where: { id: attendanceId },
    data: {
      examPinHash: null,
      examPinIssuedAt: null,
      examPinExpiresAt: null,
      examPinAttempts: 0,
      examPinLockedUntil: null,
    },
  });
}
