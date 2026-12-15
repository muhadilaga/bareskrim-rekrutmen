import { describe, expect, it, vi, beforeEach } from "vitest";

// Fase 1 (K-1/M-5): attendance/check tidak pernah mengembalikan PIN.
// Status pinIssued hanya untuk sesi pemilik absensi itu sendiri.

const PERIOD = {
  id: "ep-1",
  name: "Periode Ujian 1",
  isActive: true,
  isAttendanceOpen: true,
  isExamOpen: true,
  examStartTime: null,
  examEndTime: null,
  openedAt: new Date(),
  closedAt: null,
  deletedAt: null,
};

const ATTENDANCE = {
  id: "att-1",
  userId: "user-1",
  periodId: "ep-1",
  tahap: "AKADEMIK",
  status: "HADIR",
  motivation: "motivasi",
  motivationStatus: "APPROVED",
  motivationReason: "ok",
  motivationAttemptCount: 1,
  roleEligible: true,
  ownershipStatus: "PENDING",
  examPinHash: "hash-rahasia-tidak-boleh-bocor",
  createdAt: new Date("2026-12-14T10:00:00.000Z"),
};

const state: { sessionUser: Record<string, unknown> | null } = { sessionUser: null };

const mockPrisma = {
  examPeriod: { findFirst: vi.fn(async () => PERIOD) },
  user: {
    findFirst: vi.fn(async () => ({
      id: "user-1",
      username: "CasisSatu",
      displayName: "Casis Satu",
      discordUsername: "korban.discord",
      avatarUrl: null,
      policeGroupRank: "CASIS",
      robloxId: 123n,
      ownershipVerifiedAt: null,
    })),
    findUnique: vi.fn(async () => null),
    update: vi.fn(async () => ({})),
  },
  application: { findFirst: vi.fn(async () => null) },
  attendance: { findFirst: vi.fn(async () => ATTENDANCE) },
};
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getSessionUser: vi.fn(async () => state.sessionUser) }));
vi.mock("@/lib/roblox", () => ({ getRobloxUserSummary: vi.fn(async () => null) }));
vi.mock("@/lib/init-schema", () => ({ ensureSchema: vi.fn(async () => {}) }));

const { GET } = await import("../route");

beforeEach(() => {
  state.sessionUser = null;
});

describe("GET /api/attendance/check — Fase 1", () => {
  it("publik: tidak ada PIN/hash di respons, pinIssued null, verificationRequired true", async () => {
    const res = await GET(new Request("http://localhost/api/attendance/check?username=CasisSatu"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("hash-rahasia-tidak-boleh-bocor");
    expect(text).not.toMatch(/"examPin"/);

    const json = JSON.parse(text) as Record<string, any>;
    expect(json.attendance.pinIssued).toBeNull();
    expect(json.attendance.ownershipStatus).toBe("PENDING");
    expect(json.verificationRequired).toBe(true);
    expect(json.ownershipVerified).toBe(false);
  });

  it("sesi pemilik: pinIssued boolean, tetap tanpa PIN/hash", async () => {
    state.sessionUser = {
      id: "user-1",
      username: "CasisSatu",
      displayName: "Casis Satu",
      discordUsername: "korban.discord",
      avatarUrl: null,
      policeGroupRank: "CASIS",
      robloxId: 123n,
      ownershipVerifiedAt: new Date("2026-01-05T00:00:00.000Z"),
    };
    const res = await GET(new Request("http://localhost/api/attendance/check"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("hash-rahasia-tidak-boleh-bocor");

    const json = JSON.parse(text) as Record<string, any>;
    expect(json.attendance.pinIssued).toBe(true);
    expect(json.ownershipVerified).toBe(true);
  });
});
