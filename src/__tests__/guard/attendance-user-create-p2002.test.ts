import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

// ============================================================================
// Perbaikan 17 Des 2026 — dua casis menerima 500 "Gagal menyimpan absensi".
//
// Penyebab: jalur publik membuat baris User dengan `prisma.user.create`
// tanpa menangani tabrakan unique `username`/`robloxId` (P2002). Tabrakan
// terjadi bila baris User sebenarnya sudah ada tetapi tidak terlihat oleh
// whitelist (soft-deleted tersaring `deletedAt: null`) atau robloxId sudah
// terpakai username lama (username Roblox berubah). P2002 naik ke catch-all
// dan absensi tidak pernah tercatat.
//
// Perbaikan: create yang menabrak P2002 mengambil User yang sudah ada dan
// melanjutkan alur; User soft-deleted dijawab 403 jelas, bukan 500.
// ============================================================================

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

function p2002like(code: string) {
  return new Prisma.PrismaClientKnownRequestError("Transient DB error", {
    code,
    clientVersion: "test",
  });
}

function p2002(target: string[]) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
    meta: { target },
  });
}

const EXISTING_USER = {
  id: "user-existing",
  robloxId: 777n,
  username: "CasisLama",
  displayName: "Casis Lama",
  discordUsername: null,
  sessionVersion: 1,
  ownershipVerifiedAt: null,
  verificationMethod: null,
  deletedAt: null as Date | null,
};

const state: {
  whitelistUser: unknown;
  whitelistApplication: unknown;
  dbUserByUsername: unknown;
  dbUserByRobloxId: unknown;
  robloxSummary: { id: number; avatarUrl: string | null; displayName?: string; policeGroupRank?: string } | null;
  attendanceCreateCalls: Array<Record<string, unknown>>;
  userCreateCalls: number;
} = {
  whitelistUser: null,
  whitelistApplication: null,
  dbUserByUsername: null,
  dbUserByRobloxId: null,
  robloxSummary: { id: 777, avatarUrl: null },
  attendanceCreateCalls: [],
  userCreateCalls: 0,
};

const mockPrisma = {
  user: {
    findFirst: vi.fn(async () => state.dbUserByUsername),
    findUnique: vi.fn(async () => state.dbUserByRobloxId),
    create: vi.fn(async () => {
      state.userCreateCalls += 1;
      throw p2002(["robloxId"]);
    }),
    update: vi.fn(async (args: { data: Record<string, unknown> }) => ({
      ...EXISTING_USER,
      ...args.data,
    })),
  },
  application: {
    findFirst: vi.fn(async () => null),
    update: vi.fn(async () => ({})),
  },
  examPeriod: { findFirst: vi.fn(async () => PERIOD) },
  blacklistEntry: { findFirst: vi.fn(async () => null) },
  verdictEntry: { findFirst: vi.fn(async () => null) },
  attendance: {
    findUnique: vi.fn(async () => null),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.attendanceCreateCalls.push(args.data);
      return {
        id: "att-new",
        status: "HADIR",
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
        ...args.data,
      };
    }),
  },
};

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn(async () => null),
  signCasisPortalSession: vi.fn(async () => "test-portal-token"),
  attachCasisSessionCookie: (res: { cookies: { set: (...a: unknown[]) => void } }, token: string) => {
    res.cookies.set("brk_token", token, { httpOnly: true, path: "/" });
    return res;
  },
}));
vi.mock("@/lib/audit", () => ({ logStudentAction: vi.fn(async () => {}) }));
vi.mock("@/lib/rate-limit", () => {
  const ok = { ok: true, retryAfterSeconds: 0 };
  return {
    clientIp: () => "127.0.0.1",
    createRateLimiter: () => ({ check: () => ok }),
    userSubmitLimiter: { check: () => ok },
  };
});
vi.mock("@/lib/discord-api", () => ({
  validateDiscordInput: (raw: string) => {
    const clean = (raw ?? "").trim().replace(/^@+/, "");
    if (!clean) return { ok: false, message: "Username Discord wajib diisi." };
    return { ok: true, value: clean, kind: "username" };
  },
}));
vi.mock("@/lib/attendance-eval", () => ({
  evaluateMotivation: () => ({ status: "REVIEW", roleEligible: false, reason: "test" }),
  verifyCandidateWhitelist: vi.fn(async () => ({
    allowed: true,
    user: state.whitelistUser,
    application: state.whitelistApplication,
  })),
}));
vi.mock("@/lib/roblox", () => ({
  getRobloxUserSummary: vi.fn(async () => state.robloxSummary),
}));
vi.mock("@/lib/application-service", () => ({
  ensureCandidateApplication: vi.fn(async () => null),
}));
vi.mock("@/lib/ownership", () => ({
  finalizeOwnershipVerification: vi.fn(async () => ({
    discordBound: false,
    roleAssigned: false,
    roleError: null,
  })),
}));
vi.mock("@/lib/akademik-role", () => ({
  ensureAkademikRole: vi.fn(async () => ({
    status: "pending_verification",
    roleAssigned: false,
    roleError: null,
  })),
}));

const route = await import("@/app/api/attendance/submit/route");

function post(body: unknown): Request {
  return new Request("http://localhost/api/attendance/submit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const BODY = {
  robloxUsername: "CasisBaru",
  discordUsername: "casisbaru",
  motivation: "Saya ingin mengabdi.",
};

beforeEach(() => {
  state.whitelistUser = null;
  state.whitelistApplication = null;
  state.dbUserByUsername = null;
  state.dbUserByRobloxId = null;
  state.robloxSummary = { id: 777, avatarUrl: null };
  state.attendanceCreateCalls = [];
  state.userCreateCalls = 0;
  vi.clearAllMocks();
});

describe("P2002 pada user.create jalur publik absensi", () => {
  it("1. robloxId sudah terpakai user lain (username Roblox berubah): absensi tetap tercatat untuk user lama", async () => {
    state.dbUserByRobloxId = EXISTING_USER;

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(state.attendanceCreateCalls).toHaveLength(1);
    expect(state.attendanceCreateCalls[0]!.userId).toBe("user-existing");
    expect(json.message).not.toMatch(/gagal menyimpan absensi/i);
  });

  it("2. user yang ditemukan kembali soft-deleted: 403 jelas, absensi tidak dibuat", async () => {
    state.dbUserByRobloxId = { ...EXISTING_USER, deletedAt: new Date("2026-12-01T00:00:00.000Z") };

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.message).toMatch(/tidak aktif/i);
    expect(state.attendanceCreateCalls).toHaveLength(0);
  });

  it("3. cabang application: user lama soft-deleted dijawab 403, bukan lanjut diam-diam", async () => {
    state.whitelistApplication = {
      id: "app-1",
      robloxUsername: "CasisLama",
      fullName: "Casis Lama",
      userId: null,
    };
    state.dbUserByUsername = { ...EXISTING_USER, deletedAt: new Date("2026-12-01T00:00:00.000Z") };

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.message).toMatch(/tidak aktif/i);
    expect(state.attendanceCreateCalls).toHaveLength(0);
  });

  it("4. P2002 tanpa user yang bisa ditemukan kembali tetap 500 (tidak ditelan)", async () => {
    state.dbUserByRobloxId = null;

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.message).toMatch(/gagal menyimpan absensi/i);
    expect(state.attendanceCreateCalls).toHaveLength(0);
  });

  it("5. 500 tidak menampilkan kode ref di pesan casis, ref tetap ada untuk penelusuran", async () => {
    state.dbUserByRobloxId = null;

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(500);
    // Kontrak baru (permintaan pemilik 17 Des 2026): casis tidak melihat
    // kode error apa pun. Ref tetap disertakan sebagai field JSON + log
    // agar instruktur bisa menelusuri, tetapi teks pesan bersih dari kode.
    expect(json.ref).toMatch(/^ABS-[A-Z0-9]{6}$/);
    expect(json.message).not.toContain(json.ref);
    expect(json.message).not.toMatch(/ABS-[A-Z0-9]{6}/);
    expect(JSON.stringify(json)).not.toContain("P2002");
    expect(JSON.stringify(json)).not.toContain("robloxId");
  });

  it("7. P2002 pada username dengan robloxId placeholder di baris lama: ditemukan via username, absensi tercatat", async () => {
    // Kasus freestagstr 17 Des 19:44 WIB: baris lama username sama,
    // robloxId placeholder negatif; pencarian robloxId tidak menemukan.
    state.dbUserByRobloxId = null;
    state.dbUserByUsername = { ...EXISTING_USER, username: "CasisBaru", robloxId: -12345n };
    mockPrisma.user.create.mockImplementationOnce(async () => {
      throw p2002(["username"]);
    });

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(state.attendanceCreateCalls).toHaveLength(1);
    expect(state.attendanceCreateCalls[0]!.userId).toBe("user-existing");
  });

  it("6. error DB transien (P2024) pada create absensi di-retry sekali lalu berhasil", async () => {
    state.dbUserByRobloxId = EXISTING_USER;
    let attempts = 0;
    mockPrisma.attendance.create.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      attempts += 1;
      if (attempts === 1) throw p2002like("P2024");
      state.attendanceCreateCalls.push(args.data);
      return {
        id: "att-new",
        status: "HADIR",
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
        ...args.data,
      };
    });

    const res = await route.POST(post(BODY));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(state.attendanceCreateCalls).toHaveLength(1);
  });
});
