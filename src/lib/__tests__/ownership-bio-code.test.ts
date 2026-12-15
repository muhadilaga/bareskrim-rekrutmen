import { describe, expect, it, vi, beforeEach } from "vitest";

// Fase 1: bio-code fallback. Kode sekali pakai BRK-XXXXXXXX ditaruh casis di
// deskripsi profil Roblox; server membaca deskripsi SEGAR lalu mencocokkan hash.

type Challenge = {
  id: string;
  robloxId: bigint;
  userId: string | null;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  consumedAt: Date | null;
  createdAt: Date;
};

const state: {
  user: Record<string, unknown> | null;
  challenges: Challenge[];
  description: string;
  userUpdates: Array<Record<string, unknown>>;
  attendanceUpdates: Array<Record<string, unknown>>;
} = {
  user: null,
  challenges: [],
  description: "",
  userUpdates: [],
  attendanceUpdates: [],
};

const mockPrisma = {
  user: {
    findUnique: vi.fn(async () => state.user),
    update: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.userUpdates.push(args.data);
      state.user = { ...(state.user ?? {}), ...args.data };
      return state.user;
    }),
    upsert: vi.fn(async () => state.user),
  },
  examPeriod: {
    findFirst: vi.fn(async () => ({ id: "ep-1" })),
  },
  attendance: {
    findFirst: vi.fn(async () => ({
      id: "att-1",
      userId: "user-1",
      periodId: "ep-1",
      discordUsername: null,
      ownershipStatus: "PENDING",
    })),
    update: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.attendanceUpdates.push(args.data);
      return {};
    }),
  },
  ownershipChallenge: {
    create: vi.fn(async (args: { data: Partial<Challenge> }) => {
      const row: Challenge = {
        id: `ch-${state.challenges.length + 1}`,
        robloxId: 123n,
        userId: null,
        codeHash: "",
        expiresAt: new Date(),
        attempts: 0,
        consumedAt: null,
        createdAt: new Date(),
        ...args.data,
      };
      state.challenges.push(row);
      return row;
    }),
    findFirst: vi.fn(async () => {
      const open = state.challenges
        .filter((c) => !c.consumedAt && c.expiresAt.getTime() > Date.now())
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return open[0] ?? null;
    }),
    updateMany: vi.fn(async (args: { data: Partial<Challenge> }) => {
      for (const c of state.challenges) if (!c.consumedAt) Object.assign(c, args.data);
      return { count: state.challenges.length };
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Partial<Challenge> }) => {
      const row = state.challenges.find((c) => c.id === args.where.id)!;
      Object.assign(row, args.data);
      return row;
    }),
  },
};
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/roblox", () => ({
  resolveUserByUsername: vi.fn(async () => ({
    id: 123,
    name: "CasisSatu",
    displayName: "Casis Satu",
  })),
  getRobloxProfileDescription: vi.fn(async () => state.description),
}));

vi.mock("@/lib/akademik-role", () => ({
  ensureAkademikRole: vi.fn(async () => ({
    status: "assigned",
    roleAssigned: true,
    roleError: null,
    roleAttempts: 1,
    discordBound: true,
  })),
}));

vi.mock("@/lib/audit", () => ({ logStudentAction: vi.fn(async () => {}) }));

process.env.JWT_SECRET = "test-jwt-secret-for-bio-code-0123456789";
const { issueBioCode, checkBioCode, BIO_CODE_MAX_ATTEMPTS } = await import("@/lib/ownership");

beforeEach(() => {
  state.user = {
    id: "user-1",
    robloxId: 123n,
    username: "CasisSatu",
    displayName: "Casis Satu",
    discordUsername: null,
    discordId: null,
    ownershipVerifiedAt: null,
    verificationMethod: null,
    sessionVersion: 1,
    deletedAt: null,
  };
  state.challenges = [];
  state.description = "";
  state.userUpdates = [];
  state.attendanceUpdates = [];
});

describe("bio-code — issue", () => {
  it("menerbitkan kode BRK-XXXXXXXX dan menyimpan hanya hash-nya", async () => {
    const issued = await issueBioCode("CasisSatu");
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(issued.code).toMatch(/^BRK-[A-Z2-9]{8}$/);
    expect(state.challenges).toHaveLength(1);
    expect(state.challenges[0]!.codeHash).not.toContain(issued.code);
    expect(state.challenges[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("username tidak ditemukan -> gagal tanpa challenge", async () => {
    const { resolveUserByUsername } = await import("@/lib/roblox");
    vi.mocked(resolveUserByUsername).mockResolvedValueOnce(null);
    const issued = await issueBioCode("TidakAda");
    expect(issued.ok).toBe(false);
    expect(state.challenges).toHaveLength(0);
  });
});

describe("bio-code — check", () => {
  it("kode benar di deskripsi -> terverifikasi, absensi VERIFIED", async () => {
    const issued = await issueBioCode("CasisSatu");
    if (!issued.ok) throw new Error("issue gagal");
    state.description = `Halo! Kode saya ${issued.code} terima kasih.`;

    const result = await checkBioCode("CasisSatu");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userId).toBe("user-1");
    // finalize menandai user terverifikasi + absensi VERIFIED
    expect(state.userUpdates.some((u) => u.ownershipVerifiedAt instanceof Date)).toBe(true);
    expect(state.attendanceUpdates.some((a) => a.ownershipStatus === "VERIFIED")).toBe(true);
    // challenge terpakai (sekali pakai)
    expect(state.challenges[0]!.consumedAt).not.toBeNull();
  });

  it("kode salah -> gagal, percobaan bertambah, user tetap belum terverifikasi", async () => {
    await issueBioCode("CasisSatu");
    state.description = "BRK-AAAA2222 bukan kode saya";

    const result = await checkBioCode("CasisSatu");
    expect(result.ok).toBe(false);
    expect(state.challenges[0]!.attempts).toBe(1);
    expect(state.userUpdates).toHaveLength(0);
  });

  it("kode kedaluwarsa -> gagal", async () => {
    const issued = await issueBioCode("CasisSatu");
    if (!issued.ok) throw new Error("issue gagal");
    state.challenges[0]!.expiresAt = new Date(Date.now() - 1000);
    state.description = issued.code;

    const result = await checkBioCode("CasisSatu");
    expect(result.ok).toBe(false);
    expect(state.userUpdates).toHaveLength(0);
  });

  it(`percobaan ke-${BIO_CODE_MAX_ATTEMPTS + 1} menghanguskan challenge`, async () => {
    const issued = await issueBioCode("CasisSatu");
    if (!issued.ok) throw new Error("issue gagal");
    state.description = "tanpa kode";
    for (let i = 0; i < BIO_CODE_MAX_ATTEMPTS; i++) {
      const r = await checkBioCode("CasisSatu");
      expect(r.ok).toBe(false);
    }
    expect(state.challenges[0]!.consumedAt).toBeNull();
    const over = await checkBioCode("CasisSatu");
    expect(over.ok).toBe(false);
    expect(state.challenges[0]!.consumedAt).not.toBeNull();
    // Sekalipun sekarang deskripsi benar, challenge sudah hangus.
    state.description = issued.code;
    const after = await checkBioCode("CasisSatu");
    expect(after.ok).toBe(false);
  });
});
