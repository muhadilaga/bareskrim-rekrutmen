import { describe, expect, it, vi, beforeEach } from "vitest";

// ensureAkademikRole: satu pintu idempoten pemberian role Tahap Akademik.
// Kegagalan Discord tercatat (roleError/roleAttempts), bukan hilang diam-diam.

const state: {
  attendance: Record<string, any> | null;
  updates: Array<Record<string, unknown>>;
  userUpdates: Array<Record<string, unknown>>;
} = { attendance: null, updates: [], userUpdates: [] };

const mockPrisma = {
  attendance: {
    findUnique: vi.fn(async () => state.attendance),
    update: vi.fn(async (args: { data: Record<string, any> }) => {
      state.updates.push(args.data);
      const attempts =
        typeof args.data.roleAttempts === "object"
          ? (state.attendance!.roleAttempts ?? 0) + (args.data.roleAttempts.increment ?? 0)
          : state.attendance!.roleAttempts;
      if (state.attendance) {
        state.attendance = { ...state.attendance, ...args.data, roleAttempts: attempts };
      }
      return { roleAttempts: attempts };
    }),
  },
  user: {
    update: vi.fn(async (args: { data: Record<string, unknown> }) => {
      state.userUpdates.push(args.data);
      return {};
    }),
  },
};
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const assignMock = vi.fn();
const resolveMock = vi.fn();
vi.mock("@/lib/discord-api", () => ({
  getDiscordConfig: vi.fn(async () => ({
    token: "token-uji",
    guildId: "guild-1",
    tahapAkademikRoleId: "role-1",
    tahapInterviewRoleId: "",
  })),
  resolveDiscordMemberDetailed: resolveMock,
  assignDiscordRoleAndNickname: assignMock,
}));

const { ensureAkademikRole } = await import("@/lib/akademik-role");

function baseAttendance(over: Record<string, unknown> = {}) {
  return {
    id: "att-1",
    roleEligible: true,
    ownershipStatus: "VERIFIED",
    roleAssignedAt: null,
    roleError: null,
    roleAttempts: 0,
    discordUserId: "casis.discord",
    deletedAt: null,
    user: {
      id: "user-1",
      username: "CasisSatu",
      discordId: null,
      discordUsername: null,
    },
    ...over,
  };
}

beforeEach(() => {
  state.attendance = baseAttendance();
  state.updates = [];
  state.userUpdates = [];
  assignMock.mockReset();
  resolveMock.mockReset();
});

describe("ensureAkademikRole", () => {
  it("sukses: role terpasang, roleAssignedAt tercatat, Discord terikat snowflake", async () => {
    resolveMock.mockResolvedValue({ ok: true, member: { id: "123456789012345678", username: "casis.discord" } });
    assignMock.mockResolvedValue({ ok: true, message: "ok", nicknameOk: true, discordUserId: "123456789012345678" });

    const result = await ensureAkademikRole("att-1");
    expect(result.status).toBe("assigned");
    expect(result.roleAssigned).toBe(true);
    expect(state.userUpdates[0]).toMatchObject({ discordId: "123456789012345678" });
    expect(state.updates.some((u) => u.roleAssignedAt instanceof Date)).toBe(true);
  });

  it("idempoten: roleAssignedAt sudah terisi -> tidak memanggil Discord lagi", async () => {
    state.attendance = baseAttendance({ roleAssignedAt: new Date(), roleAttempts: 1 });
    const result = await ensureAkademikRole("att-1");
    expect(result.status).toBe("assigned");
    expect(assignMock).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it("gagal permanen (belum join guild): roleError + roleAttempts tercatat", async () => {
    resolveMock.mockResolvedValue({
      ok: false,
      errorKind: "not_in_guild",
      message: "Akun Discord belum bergabung ke server Pusdik.",
    });
    const result = await ensureAkademikRole("att-1");
    expect(result.status).toBe("failed");
    expect(result.roleAssigned).toBe(false);
    expect(result.errorKind).toBe("not_in_guild");
    expect(result.roleAttempts).toBe(1);
    expect(state.updates.some((u) => String(u.roleError).includes("belum bergabung"))).toBe(true);
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("gagal transien saat assign: tercatat, percobaan berikutnya bisa sukses", async () => {
    state.attendance = baseAttendance({
      user: { id: "user-1", username: "CasisSatu", discordId: "123456789012345678", discordUsername: "casis.discord" },
    });
    assignMock.mockResolvedValueOnce({ ok: false, errorKind: "transient", message: "Discord API 503", nicknameOk: false });
    const first = await ensureAkademikRole("att-1");
    expect(first.status).toBe("failed");
    expect(first.roleAttempts).toBe(1);

    assignMock.mockResolvedValueOnce({ ok: true, message: "ok", nicknameOk: true });
    const second = await ensureAkademikRole("att-1");
    expect(second.status).toBe("assigned");
    expect(second.roleAttempts).toBe(2);
  });

  it("belum terverifikasi: pending_verification, Discord tidak dipanggil", async () => {
    state.attendance = baseAttendance({ ownershipStatus: "PENDING" });
    const result = await ensureAkademikRole("att-1");
    expect(result.status).toBe("pending_verification");
    expect(result.roleAssigned).toBe(false);
    expect(assignMock).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it("tidak layak: not_eligible tanpa percobaan", async () => {
    state.attendance = baseAttendance({ roleEligible: false });
    const result = await ensureAkademikRole("att-1");
    expect(result.status).toBe("not_eligible");
    expect(assignMock).not.toHaveBeenCalled();
  });
});
