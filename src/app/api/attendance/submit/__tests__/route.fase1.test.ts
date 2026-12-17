import { describe, expect, it, vi, beforeEach } from "vitest";

// Fase 1 (K-1): pencatatan absensi dipisahkan dari penerbitan hak.
// Jalur publik (tanpa sesi terverifikasi) hanya mencatat PENDING:
// tanpa cookie sesi, tanpa PIN, tanpa menimpa Discord user lama.

const PERIOD = {
  id: "ep-1",
  name: "Periode Ujian 1",
  isActive: true,
  isAttendanceOpen: true,
  isExamOpen: true,
  examStartTime: null,
  examEndTime: null,
  recruitmentPeriodId: "rp-1",
};

const state: {
  sessionUser: Record<string, unknown> | null;
  whitelistUser: Record<string, unknown> | null;
  existingAttendance: Record<string, unknown> | null;
  userCreateCalls: Array<Record<string, unknown>>;
  userUpdateCalls: Array<Record<string, unknown>>;
  attendanceCreateCalls: Array<Record<string, unknown>>;
  attendanceUpdateCalls: Array<Record<string, unknown>>;
} = {
  sessionUser: null,
  whitelistUser: null,
  existingAttendance: null,
  userCreateCalls: [],
  userUpdateCalls: [],
  attendanceCreateCalls: [],
  attendanceUpdateCalls: [],
};

function baseUser(over: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    robloxId: 123n,
    username: "CasisSatu",
    displayName: "Casis Satu",
    discordUsername: "korban.discord",
    discordId: "111111111111111111",
    sessionVersion: 1,
    ownershipVerifiedAt: null,
    verificationMethod: null,
    matraBlocked: false,
    deletedAt: null,
    ...over,
  };
}

const mockPrisma = {
  user: {
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async () => state.whitelistUser),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.userCreateCalls.push(args.data);
      return baseUser({ ...args.data, id: "user-new", discordUsername: null });
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      state.userUpdateCalls.push(args.data);
      return baseUser({ ...args.data });
    }),
  },
  application: { update: vi.fn(async () => ({})) },
  blacklistEntry: { findFirst: vi.fn(async () => null) },
  verdictEntry: { findFirst: vi.fn(async () => null) },
  examPeriod: { findFirst: vi.fn(async () => PERIOD) },
  attendance: {
    findUnique: vi.fn(async () => state.existingAttendance),
    findFirst: vi.fn(async () => state.existingAttendance),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.attendanceCreateCalls.push(args.data);
      return { id: "att-1", createdAt: new Date(), ...args.data };
    }),
    update: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.attendanceUpdateCalls.push(args.data);
      return { id: "att-1", createdAt: new Date(), ...(state.existingAttendance ?? {}), ...args.data };
    }),
  },
};
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn(async () => state.sessionUser),
  signCasisPortalSession: vi.fn(async () => "portal-token"),
  attachCasisSessionCookie: (res: { cookies: { set: (...a: unknown[]) => void } }, token: string) => {
    res.cookies.set("brk_token", token, { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    return res;
  },
}));

vi.mock("@/lib/candidate-guard", () => ({
  requireCurrentCandidateEligibility: vi.fn(async () => ({
    user: state.sessionUser,
    application: { id: "app-1", registrationId: "XLI-01-ABC", recruitmentPeriodId: "rp-1", status: "DITERIMA", verifiedAt: new Date() },
    examPeriod: { ...PERIOD, description: null, seed: 1, mcqCount: 15, essayCount: 5, passThreshold: 70, openedAt: new Date(), closedAt: null },
    recruitmentPeriod: { id: "rp-1", code: "XLI-01", name: "Angkatan", isActive: true, openedAt: new Date(), closedAt: new Date() },
  })),
  assertEligibilityStillValid: vi.fn(async () => {}),
}));

vi.mock("@/lib/attendance-eval", () => ({
  verifyCandidateWhitelist: vi.fn(async () => ({
    allowed: true,
    user: state.whitelistUser ?? undefined,
  })),
  evaluateMotivation: vi.fn(() => ({ status: "APPROVED", roleEligible: true, reason: "ok" })),
}));

vi.mock("@/lib/roblox", () => ({
  getRobloxUserSummary: vi.fn(async () => ({
    id: 123,
    displayName: "Casis Satu",
    avatarUrl: null,
    policeGroupRank: "CASIS",
  })),
}));

vi.mock("@/lib/application-service", () => ({
  ensureCandidateApplication: vi.fn(async () => null),
}));

const finalizeMock = vi.fn(async () => ({ discordBound: true, roleAssigned: true, roleError: null }));
vi.mock("@/lib/ownership", () => ({ finalizeOwnershipVerification: finalizeMock }));

const ensureRoleMock = vi.fn(
  async (): Promise<{
    status: string;
    roleAssigned: boolean;
    roleError: string | null;
    roleAttempts: number;
    discordBound: boolean;
  }> => ({
    status: "assigned",
    roleAssigned: true,
    roleError: null,
    roleAttempts: 1,
    discordBound: true,
  })
);
vi.mock("@/lib/akademik-role", () => ({ ensureAkademikRole: ensureRoleMock }));

vi.mock("@/lib/discord-api", () => ({
  validateDiscordInput: (raw: string) => {
    const clean = (raw ?? "").trim().replace(/^@+/, "");
    if (!clean) return { ok: false, message: "Username Discord wajib diisi." };
    if (/^\d{17,20}$/.test(clean)) return { ok: true, value: clean, kind: "snowflake" };
    if (/^[a-z0-9._]{2,32}$/.test(clean) && clean === clean.toLowerCase()) return { ok: true, value: clean, kind: "username" };
    if (/^.{2,32}#\d{4}$/.test(clean)) return { ok: true, value: clean, kind: "legacy" };
    return { ok: false, message: "Format Discord tidak valid." };
  },
}));

vi.mock("@/lib/audit", () => ({ logStudentAction: vi.fn(async () => {}) }));

const alwaysOk = { ok: true, retryAfterSeconds: 0 };
vi.mock("@/lib/rate-limit", () => ({
  clientIp: () => "127.0.0.1",
  createRateLimiter: () => ({ check: () => alwaysOk }),
  userSubmitLimiter: { check: () => alwaysOk },
}));

const { POST } = await import("../route");

function post(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/attendance/submit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const PUBLIC_BODY = {
  robloxUsername: "CasisSatu",
  discordUserId: "penyerang.discord",
  motivation: "Saya ingin mengabdi sebagai penyidik reserse kriminal yang profesional.",
};

beforeEach(() => {
  state.sessionUser = null;
  state.whitelistUser = null;
  state.existingAttendance = null;
  state.userCreateCalls = [];
  state.userUpdateCalls = [];
  state.attendanceCreateCalls = [];
  state.attendanceUpdateCalls = [];
  finalizeMock.mockClear();
  ensureRoleMock.mockClear();
});

describe("POST /api/attendance/submit — jalur publik (K-1)", () => {
  it("user baru: absensi PENDING, tanpa cookie, tanpa PIN, Discord tidak diikat ke user", async () => {
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.ownershipStatus).toBe("PENDING");
    expect(json.verificationRequired).toBe(true);
    expect(json).not.toHaveProperty("examPin");
    expect(JSON.stringify(json)).not.toMatch(/examPin/);

    // User dibuat TANPA discordUsername penyerang.
    expect(state.userCreateCalls).toHaveLength(1);
    expect(state.userCreateCalls[0]!.discordUsername).toBeNull();
    // Klaim Discord hanya di baris absensi.
    expect(state.attendanceCreateCalls).toHaveLength(1);
    expect(state.attendanceCreateCalls[0]!.discordUserId).toBe("penyerang.discord");
    expect(state.attendanceCreateCalls[0]!.ownershipStatus).toBe("PENDING");
    // Tidak ada finalisasi/role dari jalur publik.
    expect(finalizeMock).not.toHaveBeenCalled();
  });

  it("user lama (korban): Discord korban TIDAK ditimpa oleh klaim penyerang", async () => {
    state.whitelistUser = baseUser();
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();

    // Tidak ada update user yang menyentuh discordUsername/discordId.
    for (const data of state.userUpdateCalls) {
      expect(data).not.toHaveProperty("discordUsername");
      expect(data).not.toHaveProperty("discordId");
    }
    expect(state.attendanceCreateCalls[0]!.ownershipStatus).toBe("PENDING");
    expect(finalizeMock).not.toHaveBeenCalled();
  });

  it("absensi sudah ada: jalur publik ditolak 409, motivasi tidak bisa direvisi anonim", async () => {
    state.whitelistUser = baseUser();
    state.existingAttendance = {
      id: "att-1",
      userId: "user-1",
      periodId: "ep-1",
      status: "APPROVED",
      roleEligible: true,
      ownershipStatus: "PENDING",
      discordUsername: "korban.discord",
      examPinHash: null,
    };
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(409);
    expect(res.headers.get("set-cookie")).toBeNull();
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.verificationRequired).toBe(true);
    expect(state.attendanceUpdateCalls).toHaveLength(0);
    expect(state.attendanceCreateCalls).toHaveLength(0);
  });

  it("format Discord tidak valid -> 400 sebelum apa pun ditulis", async () => {
    const res = await POST(post({ ...PUBLIC_BODY, discordUserId: "bukan discord!!" }));
    expect(res.status).toBe(400);
    expect(state.attendanceCreateCalls).toHaveLength(0);
    expect(state.userCreateCalls).toHaveLength(0);
  });
});

describe("POST /api/attendance/submit — jalur terverifikasi", () => {
  it("sesi terverifikasi: absensi VERIFIED + cookie portal 12 jam + finalize dipanggil", async () => {
    state.sessionUser = baseUser({
      ownershipVerifiedAt: new Date("2026-01-05T00:00:00.000Z"),
      verificationMethod: "ROBLOX_OIDC",
    });
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);

    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("brk_token=portal-token");

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ownershipStatus).toBe("VERIFIED");
    expect(json.verificationRequired).toBe(false);
    expect(json).not.toHaveProperty("examPin");
    expect(state.attendanceCreateCalls[0]!.ownershipStatus).toBe("VERIFIED");
    expect(finalizeMock).toHaveBeenCalledTimes(1);
    expect(ensureRoleMock).toHaveBeenCalledWith("att-1");
    expect(json.roleAssigned).toBe(true);
    expect(json.roleStatus).toBe("assigned");
  });

  it("revisi motivasi lolos: ensureAkademikRole dipanggil dan role terpasang (bug P1)", async () => {
    state.sessionUser = baseUser({
      ownershipVerifiedAt: new Date("2026-01-05T00:00:00.000Z"),
      verificationMethod: "ROBLOX_OIDC",
    });
    state.existingAttendance = {
      id: "att-1",
      userId: "user-1",
      periodId: "ep-1",
      tahap: "AKADEMIK",
      status: "HADIR",
      discordUserId: "casis.discord",
      motivation: "motivasi lama yang singkat",
      motivationStatus: "REVIEW",
      roleEligible: false,
      ownershipStatus: "VERIFIED",
      createdAt: new Date(),
    };
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(state.attendanceUpdateCalls).toHaveLength(1);
    expect(state.attendanceUpdateCalls[0]!.roleEligible).toBe(true);
    expect(ensureRoleMock).toHaveBeenCalledWith("att-1");
    expect(json.roleAssigned).toBe(true);
    expect(json.roleStatus).toBe("assigned");
    expect(String(json.message)).toContain("role Tahap Akademik terpasang");
  });

  it("revisi lolos tapi role gagal: pesan jujur, bukan sukses palsu", async () => {
    state.sessionUser = baseUser({
      ownershipVerifiedAt: new Date("2026-01-05T00:00:00.000Z"),
      verificationMethod: "ROBLOX_OIDC",
    });
    state.existingAttendance = {
      id: "att-1",
      userId: "user-1",
      periodId: "ep-1",
      tahap: "AKADEMIK",
      status: "HADIR",
      discordUserId: "casis.discord",
      motivation: "motivasi lama yang singkat",
      motivationStatus: "REVIEW",
      roleEligible: false,
      ownershipStatus: "VERIFIED",
      createdAt: new Date(),
    };
    ensureRoleMock.mockResolvedValueOnce({
      status: "failed",
      roleAssigned: false,
      roleError: "Akun Discord belum bergabung ke server Pusdik.",
      roleAttempts: 1,
      discordBound: false,
    });
    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.roleAssigned).toBe(false);
    expect(json.roleStatus).toBe("failed");
    expect(String(json.message)).toContain("role Discord belum terpasang");
    expect(String(json.message)).not.toContain("telah aktif");
  });
});

describe("POST /api/attendance/submit — ketahanan error infrastruktur", () => {
  it("P2022 sekali di whitelist: di-retry dan absensi tetap tercatat", async () => {
    const { Prisma } = await import("@prisma/client");
    const { verifyCandidateWhitelist } = await import("@/lib/attendance-eval");
    const whitelistMock = verifyCandidateWhitelist as unknown as ReturnType<typeof vi.fn>;
    whitelistMock.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError(
        "The column `User.ownershipVerifiedAt` does not exist in the current database.",
        { code: "P2022", clientVersion: "5.22.0" }
      )
    );

    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(200);
    expect(state.attendanceCreateCalls.length).toBe(1);
  });

  it("P2022 menetap: 503 ramah tanpa kode ABS di pesan", async () => {
    const { Prisma } = await import("@prisma/client");
    const { verifyCandidateWhitelist } = await import("@/lib/attendance-eval");
    const whitelistMock = verifyCandidateWhitelist as unknown as ReturnType<typeof vi.fn>;
    const p2022 = () =>
      new Prisma.PrismaClientKnownRequestError(
        "The column `User.ownershipVerifiedAt` does not exist in the current database.",
        { code: "P2022", clientVersion: "5.22.0" }
      );
    whitelistMock.mockRejectedValueOnce(p2022()).mockRejectedValueOnce(p2022());

    const res = await POST(post(PUBLIC_BODY));
    expect(res.status).toBe(503);
    const json = (await res.json()) as Record<string, unknown>;
    expect(String(json.message)).toContain("coba lagi");
    expect(String(json.message)).not.toMatch(/ABS-[A-Z0-9]{6}/);
    expect(state.attendanceCreateCalls.length).toBe(0);
  });
});
