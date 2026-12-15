import { describe, expect, it, vi, beforeEach } from "vitest";

// discord-api: resolusi username ketat (P4) + retry 429/5xx (P2) +
// config efektif env+DB (P3/M-8).

vi.mock("@/lib/runtime-settings", () => ({
  getEffectiveSettings: vi.fn(async () => ({
    discordBotToken: "token-db",
    discordGuildId: "guild-db",
    tahapAkademikRoleId: "role-db",
    tahapInterviewRoleId: "",
  })),
}));

const { validateDiscordInput, resolveDiscordMemberDetailed, discordFetch, getDiscordConfig } =
  await import("@/lib/discord-api");

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("validateDiscordInput", () => {
  it("legacy nama#1234 -> sufiks dibuang, nilai = username", () => {
    const result = validateDiscordInput("ares#1234");
    expect(result).toMatchObject({ ok: true, value: "ares", kind: "legacy" });
  });

  it("username modern diterima apa adanya", () => {
    expect(validateDiscordInput("ares_discord")).toMatchObject({ ok: true, value: "ares_discord" });
  });
});

describe("resolveDiscordMemberDetailed", () => {
  it("nama#1234 dicocokkan ke username eksak tanpa sufiks", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, [
        { user: { id: "999", username: "aresx" } },
        { user: { id: "111", username: "ares" } },
      ])
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await resolveDiscordMemberDetailed("ares#1234");
    expect(result).toMatchObject({ ok: true, member: { id: "111", username: "ares" } });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("query=ares");
  });

  it("cocok parsial DITOLAK — tidak ada fallback members[0]", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, [{ user: { id: "999", username: "aresx" } }]))
    );
    const result = await resolveDiscordMemberDetailed("ares");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorKind).toBe("not_in_guild");
  });

  it("snowflake 404 -> not_in_guild eksplisit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(404, { message: "Unknown Member" })));
    const result = await resolveDiscordMemberDetailed("123456789012345678");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorKind).toBe("not_in_guild");
      expect(result.message).toContain("belum bergabung");
    }
  });
});

describe("discordFetch retry", () => {
  it("429 lalu sukses: retry menghormati Retry-After", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, { message: "rate limited" }, { "retry-after": "0" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await discordFetch("/guilds/g/members/u/roles/r", {
      token: "t",
      method: "PUT",
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("5xx tiga kali: berhenti setelah 3 percobaan, errorKind transient", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(503, { message: "down" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await discordFetch("/guilds/g/roles", { token: "t" });
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("transient");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("403 permanen: tidak di-retry", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(403, { message: "Missing Permissions" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await discordFetch("/guilds/g/members/u/roles/r", {
      token: "t",
      method: "PUT",
    });
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("permanent");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("getDiscordConfig", () => {
  it("membaca config efektif (env + DB Admin Panel)", async () => {
    const cfg = await getDiscordConfig();
    expect(cfg.token).toBe("token-db");
    expect(cfg.guildId).toBe("guild-db");
    expect(cfg.tahapAkademikRoleId).toBe("role-db");
  });
});
