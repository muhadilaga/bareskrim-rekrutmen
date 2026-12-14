import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

// Fase 1 (M-4): admin tahap 2 hanya cocok EKSAK (snowflake/username persis).
// Hasil pencarian parsial tanpa kecocokan eksak TIDAK boleh meloloskan siapa pun
// (sebelumnya fallback members[0] bisa meloloskan orang yang salah).

process.env.DISCORD_GUILD_ID = "999999999999999999";
process.env.DISCORD_BOT_TOKEN = "test-bot-token";
process.env.JWT_SECRET = "test-jwt-secret-admin-auth-0123456789";

const { verifyAdminKeyAndDiscordStaff, isAdminKeyValid } = await import("@/lib/admin-auth");

const STAFF_ROLE_ID = "1471794305499664426";

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  process.env.ADMIN_KEY = "admin-key-test-0123456789abcdef";
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function searchResponse(members: Array<Record<string, unknown>>) {
  return { ok: true, status: 200, json: async () => members, text: async () => "" };
}

const ADMIN_MEMBER = {
  user: { id: "111111111111111111", username: "adminreskrim" },
  nick: null,
  roles: [STAFF_ROLE_ID],
};
const OTHER_MEMBER = {
  user: { id: "222222222222222222", username: "adminreskrim2" },
  nick: null,
  roles: [],
};

describe("verifyAdminKeyAndDiscordStaff — cocok eksak", () => {
  it("username eksak dengan role staff -> lolos", async () => {
    fetchMock.mockResolvedValue(searchResponse([OTHER_MEMBER, ADMIN_MEMBER]));
    const r = await verifyAdminKeyAndDiscordStaff("adminreskrim");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.discordUserId).toBe(ADMIN_MEMBER.user.id);
  });

  it("snowflake eksak dengan role staff -> lolos", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ADMIN_MEMBER,
      text: async () => "",
    });
    const r = await verifyAdminKeyAndDiscordStaff("111111111111111111");
    expect(r.ok).toBe(true);
  });

  it("hasil parsial TANPA kecocokan eksak -> ditolak (bukan members[0])", async () => {
    // Pencarian "adminreskrim" hanya mengembalikan orang lain.
    fetchMock.mockResolvedValue(searchResponse([OTHER_MEMBER]));
    const r = await verifyAdminKeyAndDiscordStaff("adminreskrim");
    expect(r.ok).toBe(false);
  });

  it("kecocokan eksak tanpa role staff -> ditolak", async () => {
    fetchMock.mockResolvedValue(searchResponse([OTHER_MEMBER]));
    const r = await verifyAdminKeyAndDiscordStaff("adminreskrim2");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(/role/i);
  });

  it("username dengan @ dan huruf besar dinormalisasi sebelum cocok eksak", async () => {
    fetchMock.mockResolvedValue(searchResponse([ADMIN_MEMBER]));
    const r = await verifyAdminKeyAndDiscordStaff("@AdminReskrim");
    expect(r.ok).toBe(true);
  });
});

describe("isAdminKeyValid", () => {
  it("kunci benar diterima, salah ditolak", () => {
    expect(isAdminKeyValid("admin-key-test-0123456789abcdef")).toBe(true);
    expect(isAdminKeyValid("admin-key-test-0123456789abcdeX")).toBe(false);
    expect(isAdminKeyValid("")).toBe(false);
    expect(isAdminKeyValid(null)).toBe(false);
  });

  it("ADMIN_KEY tidak terkonfigurasi -> selalu ditolak (fail-closed)", () => {
    delete process.env.ADMIN_KEY;
    expect(isAdminKeyValid("admin-key-test-0123456789abcdef")).toBe(false);
    expect(isAdminKeyValid("")).toBe(false);
  });
});
