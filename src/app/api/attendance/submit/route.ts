import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logStudentAction } from "@/lib/audit";
import { clientIp, createRateLimiter, userSubmitLimiter } from "@/lib/rate-limit";
import { getSessionUser, signCasisPortalSession, attachCasisSessionCookie } from "@/lib/auth";
import { validateDiscordInput } from "@/lib/discord-api";
import {
  requireCurrentCandidateEligibility,
  assertEligibilityStillValid,
  type CandidateEligibilityContext,
} from "@/lib/candidate-guard";
import { candidateGuardErrorResponse } from "@/lib/guard-response";
import {
  isExpectedUniqueViolation,
  isUniqueConstraintViolation,
  type ExpectedUniqueConstraint,
} from "@/lib/prisma-unique";
import { evaluateMotivation, verifyCandidateWhitelist } from "@/lib/attendance-eval";
import { getRobloxUserSummary } from "@/lib/roblox";
import { ensureCandidateApplication } from "@/lib/application-service";
import { finalizeOwnershipVerification, type VerificationMethod } from "@/lib/ownership";
import { ensureAkademikRole } from "@/lib/akademik-role";

// TASK 03L.2E.4.6 — Satu-satunya unique constraint pada Attendance yang relevan
// untuk race absensi (prisma/migrations/.../init_v2_baseline/migration.sql:
// CREATE UNIQUE INDEX "Attendance_userId_periodId_tahap_key"). P2002 dengan
// target lain TIDAK boleh dianggap sebagai "sudah absen".
const ATTENDANCE_UNIQUE_CONFLICTS: readonly ExpectedUniqueConstraint[] = [
  {
    fields: ["userId", "periodId", "tahap"],
    indexNames: ["Attendance_userId_periodId_tahap_key"],
  },
];

const ipLimiter = createRateLimiter({ windowMs: 60_000, max: 3 });

const VERIFY_NEXT_STEP =
  "Absensi Anda tercatat. Untuk menerima PIN ujian, verifikasi kepemilikan akun Roblox Anda (tombol Verifikasi dengan Roblox atau kode bio) di dashboard.";

const INACTIVE_ACCOUNT_MESSAGE =
  "Akun Anda tidak aktif. Silakan hubungi instruktur untuk mengaktifkan kembali akun Anda.";

/**
 * Buat baris User untuk casis jalur publik, atau ambil baris yang sudah ada
 * bila create menabrak unique `username`/`robloxId` (P2002).
 *
 * Tabrakan itu nyata di produksi: whitelist menyaring `deletedAt: null`
 * sehingga User soft-deleted terlihat "belum ada", dan username Roblox yang
 * berubah membuat robloxId lama sudah terpakai baris lain. Tanpa penanganan,
 * P2002 naik ke catch-all dan casis menerima 500 "Gagal menyimpan absensi"
 * padahal absensinya belum tercatat sama sekali.
 *
 * User yang ditemukan kembali dalam keadaan soft-deleted TIDAK dihidupkan
 * diam-diam: kembalikan `blocked` agar route menjawab 403 yang jelas.
 */
/** Kode error DB transien (koneksi/pool) yang aman di-retry sekali. */
const TRANSIENT_DB_CODES = new Set(["P1001", "P1008", "P1017", "P2024"]);

/**
 * P2022 (kolom tidak ditemukan) sesaat setelah perubahan skema bisa muncul
 * dari koneksi pooler lama yang belum menyegarkan katalognya — insiden
 * 17 Des 2026 22:59 WIB: kolom sudah ditambahkan 22:26, tetapi satu submit
 * tetap P2022 sementara endpoint cek absensi normal. Retry sekali pada
 * koneksi segar menyembuhkan kelas ini; bila tetap gagal, casis menerima
 * pesan coba-lagi yang ramah, bukan kode error.
 */
const RETRYABLE_DB_CODES = new Set([...TRANSIENT_DB_CODES, "P2022"]);

function isRetryableInfraError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    RETRYABLE_DB_CODES.has(err.code)
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("Timed out fetching a new connection") ||
    msg.includes("connection pool") ||
    msg.includes("Can't reach database server") ||
    msg.includes("Connection terminated unexpectedly") ||
    msg.includes("fetch failed") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ETIMEDOUT")
  );
}

/** Jalankan operasi baca DB; error infrastruktur yang bisa sembuh di-retry sekali. */
async function withInfraRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableInfraError(err)) throw err;
    await new Promise((r) => setTimeout(r, 300));
    return fn();
  }
}

async function createAttendanceUserOrFetchExisting(data: {
  username: string;
  displayName: string;
  robloxId: bigint;
  avatarUrl: string | null;
  policeGroupRank: string;
}): Promise<{ user: Awaited<ReturnType<typeof prisma.user.create>> } | { blocked: true }> {
  try {
    const user = await prisma.user.create({
      data: { ...data, discordUsername: null },
    });
    return { user };
  } catch (err) {
    if (!isUniqueConstraintViolation(err)) throw err;

    // Tabrakan bisa pada `username` ATAU `robloxId` — ambil baris lama
    // dengan kedua kunci. Contoh nyata (17 Des 19:44 WIB, casis
    // freestagstr): baris lama memakai username yang sama tetapi robloxId
    // placeholder negatif (ringkasan Roblox sempat gagal saat baris itu
    // dibuat), sehingga pencarian hanya-robloxId tidak menemukan apa pun
    // dan P2002 tetap naik jadi 500.
    const byRobloxId =
      data.robloxId > 0n
        ? await prisma.user.findUnique({ where: { robloxId: data.robloxId } })
        : null;
    const existing =
      byRobloxId ??
      (await prisma.user.findFirst({
        where: { username: { equals: data.username, mode: "insensitive" } },
      }));
    if (!existing) throw err;
    if (existing.deletedAt) return { blocked: true };
    return { user: existing };
  }
}

/**
 * POST /api/attendance/submit
 *
 * Fase 1 (K-1): "mencatat absensi" dipisahkan dari "menerbitkan hak".
 * - Jalur publik (tanpa sesi terverifikasi): absensi tercatat PENDING.
 *   Respons TIDAK berisi PIN, TIDAK memasang cookie sesi, TIDAK memasang
 *   role Discord, dan TIDAK menimpa data Discord user yang sudah ada.
 *   Input Discord hanya disimpan sebagai klaim di baris absensi.
 * - Jalur sesi terverifikasi (getSessionUser menjamin ownershipVerifiedAt):
 *   absensi VERIFIED, Discord diikat via resolusi eksak, role dipasang,
 *   sesi portal 12 jam diterbitkan. PIN diambil terpisah via POST /api/exam/pin.
 */
export async function POST(req: Request) {
  const limited = ipLimiter.check(clientIp(req));
  if (!limited.ok) {
    return NextResponse.json(
      { ok: false, message: "Terlalu banyak percobaan. Coba lagi nanti." },
      { status: 429 }
    );
  }

  // Penanda tahap untuk diagnostik: catch-all di bawah mencatat tahap +
  // kode error, dan respons 500 menyertakan keduanya (aman ditampilkan —
  // bukan data sensitif) agar laporan casis berikutnya bisa langsung
  // ditelusuri tanpa menebak.
  let stage = "session";

  try {
    const sessionUser = await getSessionUser(req);
    const body = await req.json().catch(() => ({}));

    const robloxUsernameInput =
      typeof body.robloxUsername === "string" ? body.robloxUsername.trim() : null;
    const discordRaw =
      typeof body.discordUsername === "string"
        ? body.discordUsername.trim()
        : typeof body.discordUserId === "string"
        ? body.discordUserId.trim()
        : null;
    const motivationInput =
      typeof body.motivation === "string" ? body.motivation.trim() : "";

    // Jika tidak ada sesi valid DAN tidak ada input username roblox untuk alur portal casis -> 401
    if (!sessionUser && !robloxUsernameInput) {
      return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
    }

    // Minor 9: format Discord divalidasi sebelum menyentuh DB/API.
    const discordCheck = validateDiscordInput(discordRaw ?? "");
    if (!discordCheck.ok) {
      return NextResponse.json({ ok: false, message: discordCheck.message }, { status: 400 });
    }
    const discordClaim = discordCheck.value;

    // getSessionUser hanya mengembalikan user terverifikasi (sv + ownership).
    const verified = !!sessionUser;

    let user = sessionUser;
    let period: { id: string; isAttendanceOpen: boolean; isExamOpen?: boolean; name?: string; recruitmentPeriodId?: string | null };
    let ctx: CandidateEligibilityContext | null = null;

    if (user) {
      const userLimited = userSubmitLimiter.check(user.id);
      if (!userLimited.ok) {
        return NextResponse.json(
          { ok: false, message: `Terlalu banyak percobaan. Coba lagi dalam ${userLimited.retryAfterSeconds} detik.` },
          { status: 429 }
        );
      }

      stage = "candidate-guard";
      // Jalankan Candidate Guard untuk session user
      try {
        ctx = await requireCurrentCandidateEligibility(prisma, user);
      } catch (err) {
        const guardResponse = candidateGuardErrorResponse(err);
        if (guardResponse) return guardResponse;
        throw err;
      }

      period = ctx.examPeriod;
    } else {
      stage = "whitelist";
      // Alur portal publik: catat absensi PENDING tanpa menerbitkan hak.
      const whitelistCheck = await withInfraRetry(() =>
        verifyCandidateWhitelist(robloxUsernameInput!)
      );
      if (!whitelistCheck.allowed) {
        return NextResponse.json(
          { ok: false, message: whitelistCheck.blockReason || "Akses tidak diizinkan." },
          { status: 403 }
        );
      }

      stage = "resolve-user";
      // Dapatkan atau buat entitas user. Data Discord user yang SUDAH ADA
      // tidak pernah ditimpa dari jalur publik (K-1).
      if (whitelistCheck.user) {
        user = whitelistCheck.user;
      } else if (whitelistCheck.application) {
        const app = whitelistCheck.application;
        const existingDbUser = await prisma.user.findFirst({
          where: {
            username: { equals: app.robloxUsername, mode: "insensitive" },
          },
        });

        if (existingDbUser) {
          if (existingDbUser.deletedAt) {
            return NextResponse.json(
              { ok: false, message: INACTIVE_ACCOUNT_MESSAGE },
              { status: 403 }
            );
          }
          user = existingDbUser;
          await prisma.application.update({
            where: { id: app.id },
            data: { userId: user.id },
          }).catch(() => null);
        } else {
          let robloxId = 0;
          let avatarUrl: string | null = null;
          let policeGroupRank = "CASIS";
          try {
            const summary = await getRobloxUserSummary(app.robloxUsername);
            if (summary) {
              robloxId = summary.id;
              avatarUrl = summary.avatarUrl;
              if (summary.policeGroupRank) policeGroupRank = summary.policeGroupRank;
            }
          } catch {}

          const finalRobloxId = robloxId > 0 ? BigInt(robloxId) : BigInt(-Date.now());
          const created = await createAttendanceUserOrFetchExisting({
            username: app.robloxUsername,
            displayName: app.fullName || app.robloxUsername,
            // Klaim Discord disimpan di baris absensi, bukan diikat ke user
            // sebelum kepemilikan terverifikasi.
            robloxId: finalRobloxId,
            avatarUrl,
            policeGroupRank,
          });
          if ("blocked" in created) {
            return NextResponse.json(
              { ok: false, message: INACTIVE_ACCOUNT_MESSAGE },
              { status: 403 }
            );
          }
          user = created.user;
          await prisma.application.update({
            where: { id: app.id },
            data: { userId: user.id },
          }).catch(() => null);
        }
      } else {
        // Casis baru (auto-register saat absensi)
        let robloxId = 0;
        let avatarUrl: string | null = null;
        let policeGroupRank = "CASIS";
        let displayName = robloxUsernameInput;
        try {
          const summary = await getRobloxUserSummary(robloxUsernameInput);
          if (summary) {
            robloxId = summary.id;
            avatarUrl = summary.avatarUrl;
            if (summary.displayName) displayName = summary.displayName;
            if (summary.policeGroupRank) policeGroupRank = summary.policeGroupRank;
          }
        } catch {}

        const finalRobloxId = robloxId > 0 ? BigInt(robloxId) : BigInt(-Date.now());
        const created = await createAttendanceUserOrFetchExisting({
          username: robloxUsernameInput,
          displayName,
          robloxId: finalRobloxId,
          avatarUrl,
          policeGroupRank,
        });
        if ("blocked" in created) {
          return NextResponse.json(
            { ok: false, message: INACTIVE_ACCOUNT_MESSAGE },
            { status: 403 }
          );
        }
        user = created.user;
      }

      if (user) {
        // Sinkronisasi data publik dari API Roblox (avatar/rank/displayName).
        // Bukan data kendali penyerang; field Discord tidak disentuh.
        try {
          const summary = await getRobloxUserSummary(user.username);
          if (summary) {
            const updated = await prisma.user.update({
              where: { id: user.id },
              data: {
                ...(summary.avatarUrl ? { avatarUrl: summary.avatarUrl } : {}),
                ...(summary.policeGroupRank ? { policeGroupRank: summary.policeGroupRank } : {}),
                ...(summary.displayName ? { displayName: summary.displayName } : {}),
                ...(user.robloxId ? {} : { robloxId: BigInt(summary.id) }),
              },
            });
            user = updated;
          }
        } catch {}
      }

      if (!user) {
        return NextResponse.json(
          { ok: false, message: "Gagal memproses data calon siswa." },
          { status: 500 }
        );
      }

      stage = "active-period";
      // Ambil periode seleksi aktif
      const activePeriod = await withInfraRetry(() =>
        prisma.examPeriod.findFirst({
        where: { isActive: true, deletedAt: null },
        select: {
          id: true,
          name: true,
          isActive: true,
          isAttendanceOpen: true,
          isExamOpen: true,
          examStartTime: true,
          examEndTime: true,
          recruitmentPeriodId: true,
        },
        })
      );
      if (!activePeriod) {
        return NextResponse.json(
          { ok: false, message: "Tidak ada periode seleksi yang sedang aktif." },
          { status: 400 }
        );
      }
      period = activePeriod;
    }

    stage = "ensure-application";
    // Auto-link/ensure candidate application untuk periode ini bila belum melalui candidate guard (alur publik)
    if (!ctx && user) {
      await ensureCandidateApplication(prisma, user, period.recruitmentPeriodId).catch(() => null);
    }

    if (!period.isAttendanceOpen) {
      return NextResponse.json(
        { ok: false, message: "Absen belum dibuka" },
        { status: 403 }
      );
    }

    stage = "blacklist-verdict";
    // Guard blacklist & verdict tetap dieksekusi untuk keamanan trust boundary
    const [blacklist, verdict] = await Promise.all([
      prisma.blacklistEntry.findFirst({
        where: {
          username: { equals: user.username, mode: "insensitive" },
          category: { in: ["POLRI", "PENDIDIKAN"] },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.verdictEntry.findFirst({
        where: {
          username: { equals: user.username, mode: "insensitive" },
          status: "TIDAK_LULUS",
          deletedAt: null,
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    if (blacklist) {
      const label = blacklist.category === "PENDIDIKAN" ? "blacklist pendidikan" : "blacklist Polri";
      return NextResponse.json(
        { ok: false, message: `Akses ditolak: nama Anda terdaftar dalam ${label}.` },
        { status: 403 }
      );
    }
    if (verdict) {
      return NextResponse.json(
        { ok: false, message: "Akses ditolak: putusan sidang Anda berstatus TIDAK LULUS." },
        { status: 403 }
      );
    }

    stage = "evaluate-motivation";
    // Evaluasi motivasi casis
    const evalResult = motivationInput
      ? evaluateMotivation(motivationInput)
      : {
          status: "REVIEW" as const,
          roleEligible: false,
          reason: "Motivasi belum diisi. Silakan isi motivasi untuk mendapatkan Tahap Akademik.",
        };

    stage = "existing-attendance";
    const existing = await prisma.attendance.findUnique({
      where: {
        userId_periodId_tahap: {
          userId: user.id,
          periodId: period.id,
          tahap: "AKADEMIK",
        },
      },
    });

    // Jika absensi sudah ada:
    // Revisi motivasi HANYA untuk pemilik terverifikasi (sesi). Permintaan
    // publik atas absensi orang lain berhenti di 409 tanpa mengubah apa pun.
    if (existing) {
      if (!verified) {
        return NextResponse.json(
          {
            ok: false,
            message:
              "Anda sudah melakukan absensi. Untuk mengubah motivasi atau mengambil PIN ujian, verifikasi kepemilikan akun Roblox Anda di dashboard.",
            verificationRequired: true,
            ownershipStatus: existing.ownershipStatus,
          },
          { status: 409 }
        );
      }

      if (motivationInput && existing.motivation !== motivationInput) {
        const updatedAttendance = await prisma.attendance.update({
          where: { id: existing.id },
          data: {
            discordUserId: discordClaim,
            motivation: motivationInput,
            motivationStatus: evalResult.status,
            roleEligible: evalResult.roleEligible,
            motivationReason: evalResult.reason,
            motivationAttemptCount: { increment: 1 },
            ownershipStatus: "VERIFIED",
          },
        });

        await logStudentAction({
          userId: user.id,
          action: "ATTENDANCE_REVISION",
          periodId: period.id,
          detail: { discordUserId: discordClaim, motivationStatus: evalResult.status },
        });

        const finalize = await finalizeOwnershipVerification({
          userId: user.id,
          method: (user.verificationMethod as VerificationMethod | null) ?? "ROBLOX_OIDC",
          periodId: period.id,
        }).catch(() => null);

        // Jalur revisi WAJIB menerbitkan role bila revisi membuat casis
        // layak (bug P1: revisi lolos tapi role tidak pernah diberikan).
        // ensureAkademikRole idempoten — aman walau finalize sudah jalan.
        const ensured = await ensureAkademikRole(updatedAttendance.id).catch(() => null);
        const roleAssigned = ensured?.roleAssigned ?? finalize?.roleAssigned ?? false;
        const roleError = ensured?.roleError ?? finalize?.roleError ?? null;

        const token = await signCasisPortalSession({
          userId: user.id,
          robloxId: Number(user.robloxId || 0),
          sessionVersion: user.sessionVersion,
        });

        const response = NextResponse.json({
          ok: true,
          message: evalResult.roleEligible
            ? roleAssigned
              ? "Revisi motivasi berhasil! Motivasi Anda disetujui, role Tahap Akademik terpasang. Ambil PIN ujian Anda dari dashboard."
              : `Revisi motivasi berhasil dan disetujui, tetapi role Discord belum terpasang: ${roleError ?? "gagal diproses"}. Gunakan tombol "Coba berikan role lagi" di dashboard atau hubungi instruktur.`
            : "Revisi motivasi tercatat. Motivasi dinilai masih kurang oleh sistem dan dialihkan untuk peninjauan lebih lanjut oleh instruktur di Admin Panel.",
          roleEligible: evalResult.roleEligible,
          roleAssigned,
          roleError,
          roleStatus: ensured?.status ?? (roleAssigned ? "assigned" : "failed"),
          ownershipStatus: "VERIFIED",
          verificationRequired: false,
          motivationStatus: evalResult.status,
          motivationReason: evalResult.reason,
          attendance: {
            id: updatedAttendance.id,
            status: updatedAttendance.status,
            motivation: updatedAttendance.motivation,
            motivationStatus: updatedAttendance.motivationStatus,
            roleEligible: updatedAttendance.roleEligible,
            createdAt: updatedAttendance.createdAt.toISOString(),
          },
        });

        attachCasisSessionCookie(response, token);
        return response;
      }

      return NextResponse.json(
        { ok: false, message: "Anda sudah melakukan absensi" },
        { status: 409 }
      );
    }

    stage = "pre-write-guard";
    // Jika ada context candidate guard, verifikasi ulang sebelum write
    if (ctx) {
      try {
        await assertEligibilityStillValid(prisma, ctx);
      } catch (err) {
        const guardResponse = candidateGuardErrorResponse(err);
        if (guardResponse) return guardResponse;
        throw err;
      }
    }

    stage = "create-attendance";
    let attendance;
    const createAttendance = () =>
      prisma.attendance.create({
        data: {
          userId: user.id,
          periodId: period.id,
          tahap: "AKADEMIK",
          status: "HADIR",
          discordUserId: discordClaim,
          motivation: motivationInput || null,
          motivationStatus: evalResult.status,
          roleEligible: evalResult.roleEligible,
          motivationReason: evalResult.reason,
          motivationAttemptCount: 1,
          ownershipStatus: verified ? "VERIFIED" : "PENDING",
        },
      });
    try {
      attendance = await createAttendance();
    } catch (err) {
      if (isExpectedUniqueViolation(err, ATTENDANCE_UNIQUE_CONFLICTS)) {
        return NextResponse.json(
          { ok: false, message: "Anda sudah melakukan absensi" },
          { status: 409 }
        );
      }
      // Error infrastruktur yang bisa sembuh (koneksi/pool/skema basi
      // pasca-DDL): retry sekali. Bila percobaan pertama ternyata sempat
      // menulis, retry menabrak unique yang diharapkan dan dijawab 409 —
      // tidak ada absensi ganda.
      if (!isRetryableInfraError(err)) throw err;
      try {
        attendance = await createAttendance();
      } catch (retryErr) {
        if (isExpectedUniqueViolation(retryErr, ATTENDANCE_UNIQUE_CONFLICTS)) {
          return NextResponse.json(
            { ok: false, message: "Anda sudah melakukan absensi" },
            { status: 409 }
          );
        }
        throw retryErr;
      }
    }

    stage = "post-create";
    await logStudentAction({
      userId: user.id,
      action: "ATTENDANCE",
      periodId: period.id,
      detail: {
        discordUserId: discordClaim,
        motivationStatus: evalResult.status,
        ownershipStatus: attendance.ownershipStatus,
      },
    });

    if (!verified) {
      // Jalur publik berhenti di pencatatan: tanpa sesi, PIN, atau role.
      return NextResponse.json({
        ok: true,
        message: evalResult.roleEligible
          ? `Absensi berhasil dicatat dan motivasi Anda disetujui. ${VERIFY_NEXT_STEP}`
          : `Absensi berhasil dicatat. Motivasi Anda dinilai kurang oleh sistem dan dialihkan untuk ditinjau instruktur. ${VERIFY_NEXT_STEP}`,
        roleAssigned: false,
        roleError: null,
        roleStatus: evalResult.roleEligible ? "pending_verification" : "not_eligible",
        roleEligible: evalResult.roleEligible,
        ownershipStatus: "PENDING",
        verificationRequired: true,
        motivationStatus: evalResult.status,
        motivationReason: evalResult.reason,
        attendance: {
          id: attendance.id,
          status: attendance.status,
          motivation: attendance.motivation,
          motivationStatus: attendance.motivationStatus,
          roleEligible: attendance.roleEligible,
          createdAt: attendance.createdAt.toISOString(),
        },
        user: {
          id: user.id,
          username: user.username,
        },
      });
    }

    // Jalur terverifikasi: ikat Discord + pasang role + terbitkan sesi.
    const finalize = await finalizeOwnershipVerification({
      userId: user.id,
      method: (user.verificationMethod as VerificationMethod | null) ?? "ROBLOX_OIDC",
      periodId: period.id,
    }).catch(() => null);

    const ensured = await ensureAkademikRole(attendance.id).catch(() => null);
    const roleAssigned = ensured?.roleAssigned ?? finalize?.roleAssigned ?? false;
    const roleError = ensured?.roleError ?? finalize?.roleError ?? null;

    const token = await signCasisPortalSession({
      userId: user.id,
      robloxId: Number(user.robloxId || 0),
      sessionVersion: user.sessionVersion,
    });

    const response = NextResponse.json({
      ok: true,
      message: evalResult.roleEligible
        ? roleAssigned
          ? "Absensi berhasil! Motivasi Anda disetujui, role Tahap Akademik terpasang. Ambil PIN ujian Anda dari dashboard."
          : `Absensi berhasil dan motivasi Anda disetujui, tetapi role Discord belum terpasang: ${roleError ?? "gagal diproses"}. Gunakan tombol "Coba berikan role lagi" di dashboard atau hubungi instruktur.`
        : "Absensi berhasil dicatat! Motivasi Anda dinilai kurang oleh sistem, sehingga otomatis dialihkan untuk ditinjau lebih lanjut oleh instruktur di Admin Panel.",
      roleAssigned,
      roleError,
      roleStatus: ensured?.status ?? (roleAssigned ? "assigned" : "failed"),
      roleEligible: evalResult.roleEligible,
      ownershipStatus: "VERIFIED",
      verificationRequired: false,
      motivationStatus: evalResult.status,
      motivationReason: evalResult.reason,
      attendance: {
        id: attendance.id,
        status: attendance.status,
        motivation: attendance.motivation,
        motivationStatus: attendance.motivationStatus,
        roleEligible: attendance.roleEligible,
        createdAt: attendance.createdAt.toISOString(),
      },
      user: {
        id: user.id,
        username: user.username,
        discordUsername: user.discordUsername,
      },
    });

    attachCasisSessionCookie(response, token);
    return response;
  } catch (error) {
    const errorCode =
      error instanceof Prisma.PrismaClientKnownRequestError
        ? error.code
        : error instanceof Prisma.PrismaClientInitializationError
          ? "DB_INIT"
          : "UNKNOWN";
    // Kode refak acak yang dicatat di log bersama stage + kode Prisma.
    // Klien hanya menerima ref ini — detail internal (kode/constraint)
    // tidak bocor ke respons (aturan TASK 03L.2E.4.6), tetapi laporan
    // casis yang menyertakan ref bisa langsung ditelusuri di log Vercel.
    const ref = `ABS-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    console.error(
      `Attendance submit error: ref=${ref} stage=${stage} code=${errorCode}`,
      error
    );
    // Pesan ke casis tidak lagi memuat kode ref (permintaan pemilik
    // 17 Des 2026: casis tidak boleh melihat kode error). Ref tetap ada
    // di field JSON + log untuk penelusuran instruktur. Error
    // infrastruktur yang bisa sembuh (koneksi/pool/skema basi) dijawab
    // 503 coba-lagi, bukan 500 berkode.
    if (isRetryableInfraError(error)) {
      return NextResponse.json(
        {
          ok: false,
          message:
            "Layanan absensi sedang sibuk. Silakan coba lagi dalam 1 menit.",
          ref,
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        message:
          "Gagal menyimpan absensi. Silakan coba lagi; bila masih gagal, hubungi instruktur.",
        ref,
      },
      { status: 500 }
    );
  }
}
