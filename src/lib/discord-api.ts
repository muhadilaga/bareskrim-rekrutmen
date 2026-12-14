// ============================================================
// Discord REST API Helper - Assign & Check Role langsung
// dari server tanpa bot server terpisah.
// ============================================================

import { CONFIG } from "@/lib/constants";

const DISCORD_API = "https://discord.com/api/v10";

function botHeaders() {
  return {
    Authorization: `Bot ${CONFIG.discordBotToken}`,
    "Content-Type": "application/json",
  };
}

// ------------------------------------------------------------
// Validasi format input Discord (minor 9). Input yang diterima:
// - Snowflake ID: 17-20 digit angka
// - Username Discord modern: a-z 0-9 . _ (2-32 karakter, tanpa @)
// - Username legacy: nama#1234
// String di luar pola ini ditolak sebelum menyentuh API/DB.
// ------------------------------------------------------------
export type DiscordInputKind = "snowflake" | "username" | "legacy";

export function validateDiscordInput(
  raw: string
): { ok: true; value: string; kind: DiscordInputKind } | { ok: false; message: string } {
  const clean = (raw ?? "").trim().replace(/^@+/, "");
  if (!clean) {
    return { ok: false, message: "Username Discord wajib diisi." };
  }
  if (/^\d{17,20}$/.test(clean)) {
    return { ok: true, value: clean, kind: "snowflake" };
  }
  if (/^[a-z0-9._]{2,32}$/.test(clean.toLowerCase()) && clean === clean.toLowerCase()) {
    return { ok: true, value: clean, kind: "username" };
  }
  if (/^.{2,32}#\d{4}$/.test(clean)) {
    return { ok: true, value: clean, kind: "legacy" };
  }
  return {
    ok: false,
    message:
      "Format Discord tidak valid. Gunakan username Discord (huruf kecil, angka, titik, garis bawah) atau ID Discord (17-20 digit).",
  };
}

// Resolve Discord user ID dari username atau ID Snowflake.
// HANYA kecocokan username eksak (case-insensitive) yang diterima —
// fallback hasil pertama pencarian parsial dihapus (minor 9/M-4):
// string ambigu tidak boleh mengikat role ke orang yang salah.
export async function resolveDiscordMemberExact(
  username: string
): Promise<{ id: string; username: string } | null> {
  const clean = username.trim().replace(/^@/, "");
  if (!clean) return null;

  // Jika input berupa Snowflake ID Discord (17-20 digit angka)
  if (/^\d{17,20}$/.test(clean)) {
    try {
      const res = await fetch(`${DISCORD_API}/guilds/${CONFIG.discordGuildId}/members/${clean}`, {
        headers: botHeaders(),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const member = await res.json();
        return { id: member.user.id, username: member.user.username };
      }
      return null;
    } catch (e) {
      console.error("[Discord] direct member fetch by ID error:", e);
      return null;
    }
  }

  // Username legacy nama#1234 -> cocokkan username + discriminator eksak.
  const legacy = clean.match(/^(.{2,32})#(\d{4})$/);
  const searchTerm = legacy ? legacy[1] : clean;

  try {
    const url = `${DISCORD_API}/guilds/${CONFIG.discordGuildId}/members/search?query=${encodeURIComponent(searchTerm)}&limit=10`;
    const res = await fetch(url, {
      headers: botHeaders(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return null;
    }
    const members: Array<{
      nick?: string | null;
      user: { id: string; username: string; discriminator?: string };
    }> = await res.json();
    if (legacy) {
      const match = members.find(
        (m) =>
          m.user.username.toLowerCase() === legacy[1].toLowerCase() &&
          m.user.discriminator === legacy[2]
      );
      return match?.user ?? null;
    }
    const match = members.find(
      (m) => m.user.username.toLowerCase() === clean.toLowerCase()
    );
    return match?.user ?? null;
  } catch (e) {
    console.error("[Discord] resolveDiscordMemberExact error:", e);
    return null;
  }
}

// Nama lama dipertahankan untuk pemanggil internal; perilakunya kini eksak.
async function resolveDiscordUser(
  username: string
): Promise<{ id: string; username: string } | null> {
  return resolveDiscordMemberExact(username);
}

function roleIdFromConfig(roleName: string): string | null {
  if (roleName === "Tahap Akademik" && CONFIG.tahapAkademikRoleId) return CONFIG.tahapAkademikRoleId;
  if (roleName === "Tahap Interview" && CONFIG.tahapInterviewRoleId) return CONFIG.tahapInterviewRoleId;
  return null;
}

async function resolveRoleId(guildId: string, roleName: string): Promise<string | null> {
  const configured = roleIdFromConfig(roleName);
  if (configured) return configured;

  const res = await fetch(`${DISCORD_API}/guilds/${guildId}/roles`, {
    headers: botHeaders(),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return null;

  const roles: Array<{ id: string; name: string }> = await res.json();
  const found = roles.find((r) => r.name.toLowerCase() === roleName.toLowerCase());
  return found?.id ?? null;
}

async function assignRoleToResolvedUser(
  guildId: string,
  userId: string,
  roleId: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`${DISCORD_API}/guilds/${guildId}/members/${userId}/roles/${roleId}`, {
      method: "PUT",
      headers: botHeaders(),
      signal: AbortSignal.timeout(20_000),
    });

    if (res.ok || res.status === 204) {
      return { ok: true, message: "Role berhasil diberikan." };
    }

    const body = await res.json().catch(() => ({}));
    return { ok: false, message: `Gagal assign role: ${res.status} ${JSON.stringify(body)}` };
  } catch (e) {
    console.error("assignRoleToResolvedUser error:", e);
    return { ok: false, message: `Error assign role: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function updateNicknameByUserId(
  guildId: string,
  userId: string,
  nickname: string
): Promise<{ ok: boolean; message: string }> {
  const safeNickname = nickname.trim().slice(0, 32);
  if (!safeNickname) {
    return { ok: false, message: "Nickname kosong." };
  }

  try {
    const res = await fetch(`${DISCORD_API}/guilds/${guildId}/members/${userId}`, {
      method: "PATCH",
      headers: botHeaders(),
      body: JSON.stringify({ nick: safeNickname }),
      signal: AbortSignal.timeout(20_000),
    });

    if (res.ok || res.status === 204) {
      return { ok: true, message: "Nickname berhasil diubah." };
    }

    const body = await res.json().catch(() => ({}));
    return { ok: false, message: `Gagal ubah nickname: ${res.status} ${JSON.stringify(body)}` };
  } catch (e) {
    console.error("updateNicknameByUserId error:", e);
    return { ok: false, message: `Error ubah nickname: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export async function assignDiscordRoleAndNickname(
  username: string,
  roleName: string,
  nickname: string
): Promise<{ ok: boolean; message: string; nicknameOk: boolean; nicknameMessage?: string }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;

  if (!token || !guildId) {
    return { ok: false, message: "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).", nicknameOk: false };
  }

  const roleId = await resolveRoleId(guildId, roleName);
  if (!roleId) {
    return { ok: false, message: `Role "${roleName}" tidak ditemukan. Isi TAHAP_AKADEMIK_ROLE_ID/TAHAP_INTERVIEW_ROLE_ID atau pastikan nama role di Discord sama persis.`, nicknameOk: false };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan.", nicknameOk: false };
  }

  const roleResult = await assignRoleToResolvedUser(guildId, user.id, roleId);
  if (!roleResult.ok) return { ok: false, message: roleResult.message, nicknameOk: false };

  const nickResult = await updateNicknameByUserId(guildId, user.id, nickname);
  return {
    ok: true,
    message: roleResult.message,
    nicknameOk: nickResult.ok,
    nicknameMessage: nickResult.ok ? undefined : nickResult.message,
  };
}

// Assign role ke user Discord
export async function assignDiscordRole(
  username: string,
  roleName: string
): Promise<{ ok: boolean; message: string }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;

  if (!token || !guildId) {
    return {
      ok: false,
      message: "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).",
    };
  }

  const roleId = await resolveRoleId(guildId, roleName);
  if (!roleId) {
    return {
      ok: false,
      message: `Role "${roleName}" tidak ditemukan. Isi TAHAP_AKADEMIK_ROLE_ID/TAHAP_INTERVIEW_ROLE_ID atau pastikan nama role di Discord sama persis.`,
    };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan." };
  }

  return assignRoleToResolvedUser(guildId, user.id, roleId);
}

// Assign role ke user Discord (by role ID)
export async function assignDiscordRoleById(
  username: string,
  roleId: string
): Promise<{ ok: boolean; message: string }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;

  if (!token || !guildId || !roleId) {
    return {
      ok: false,
      message: "Discord bot belum dikonfigurasi atau roleId kosong.",
    };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan." };
  }

  try {
    const res = await fetch(
      `${DISCORD_API}/guilds/${guildId}/members/${user.id}/roles/${roleId}`,
      {
        method: "PUT",
        headers: botHeaders(),
        signal: AbortSignal.timeout(20_000),
      }
    );

    if (res.ok || res.status === 204) {
      return { ok: true, message: "Role berhasil diberikan." };
    }

    const body = await res.json().catch(() => ({}));
    return {
      ok: false,
      message: `Gagal assign role: ${res.status} ${JSON.stringify(body)}`,
    };
  } catch (e) {
    console.error("assignDiscordRoleById error:", e);
    return {
      ok: false,
      message: `Error assign role: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

// Cek apakah user punya role tertentu
export async function checkDiscordRole(
  username: string,
  roleName: string
): Promise<{ ok: boolean; hasRole: boolean }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;
  const roleId = CONFIG.tahapAkademikRoleId;

  if (!token || !guildId || !roleId) {
    // Bot belum dikonfigurasi, skip check (jangan blokir user)
    return { ok: false, hasRole: false };
  }

  const user = await resolveDiscordUser(username);
  if (!user) return { ok: false, hasRole: false };

  try {
    const res = await fetch(
      `${DISCORD_API}/guilds/${guildId}/members/${user.id}`,
      { headers: botHeaders(), signal: AbortSignal.timeout(20_000) }
    );

    if (!res.ok) return { ok: false, hasRole: false };

    const member: { roles?: string[] } = await res.json();
    const hasRole = member.roles?.includes(roleId) ?? false;
    return { ok: true, hasRole };
  } catch (e) {
    console.error("checkDiscordRole error:", e);
    return { ok: false, hasRole: false };
  }
}

export async function updateDiscordNickname(
  username: string,
  nickname: string
): Promise<{ ok: boolean; message: string }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;

  if (!token || !guildId) {
    return { ok: false, message: "Discord bot belum dikonfigurasi." };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan." };
  }

  return updateNicknameByUserId(guildId, user.id, nickname);
}

// Hapus role dari user Discord (by role ID)
export async function removeDiscordRoleById(
  username: string,
  roleId: string
): Promise<{ ok: boolean; message: string }> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;

  if (!token || !guildId || !roleId) {
    return { ok: false, message: "Discord bot belum dikonfigurasi atau roleId kosong." };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan." };
  }

  try {
    const res = await fetch(
      `${DISCORD_API}/guilds/${guildId}/members/${user.id}/roles/${roleId}`,
      {
        method: "DELETE",
        headers: botHeaders(),
        signal: AbortSignal.timeout(20_000),
      }
    );

    if (res.ok || res.status === 204) {
      return { ok: true, message: "Role berhasil dilepas." };
    }

    const body = await res.json().catch(() => ({}));
    return {
      ok: false,
      message: `Gagal melepas role: ${res.status} ${JSON.stringify(body)}`,
    };
  } catch (e) {
    console.error("removeDiscordRoleById error:", e);
    return {
      ok: false,
      message: `Error melepas role: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

// Kirim DM ke user Discord
export async function sendDiscordDM(
  username: string,
  content: string
): Promise<{ ok: boolean; message: string }> {
  const token = CONFIG.discordBotToken;

  if (!token) {
    return { ok: false, message: "Discord bot belum dikonfigurasi." };
  }

  const user = await resolveDiscordUser(username);
  if (!user) {
    return { ok: false, message: "User Discord tidak ditemukan." };
  }

  try {
    // 1. Buat DM channel
    const dmRes = await fetch(`${DISCORD_API}/users/@me/channels`, {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({ recipient_id: user.id }),
      signal: AbortSignal.timeout(20_000),
    });

    if (!dmRes.ok) {
      const body = await dmRes.json().catch(() => ({}));
      return {
        ok: false,
        message: `Gagal buat DM channel: ${dmRes.status} ${JSON.stringify(body)}`,
      };
    }

    const dmChannel: { id: string } = await dmRes.json();

    // 2. Kirim pesan ke DM channel
    const msgRes = await fetch(
      `${DISCORD_API}/channels/${dmChannel.id}/messages`,
      {
        method: "POST",
        headers: botHeaders(),
        body: JSON.stringify({ content }),
        signal: AbortSignal.timeout(20_000),
      }
    );

    if (msgRes.ok) {
      return { ok: true, message: "DM berhasil dikirim." };
    }

    const body = await msgRes.json().catch(() => ({}));
    return {
      ok: false,
      message: `Gagal kirim DM: ${msgRes.status} ${JSON.stringify(body)}`,
    };
  } catch (e) {
    console.error("sendDiscordDM error:", e);
    return {
      ok: false,
      message: `Error kirim DM: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export interface DiscordChannelMessage {
  id: string;
  content?: string;
  timestamp?: string;
  mentions?: Array<{
    id: string;
    username?: string;
    global_name?: string;
  }>;
  embeds?: Array<{
    title?: string;
    description?: string;
    fields?: Array<{ name?: string; value?: string }>;
  }>;
  message_snapshots?: Array<{
    message?: {
      content?: string;
      embeds?: Array<{
        title?: string;
        description?: string;
        fields?: Array<{ name?: string; value?: string }>;
      }>;
    };
  }>;
}

export async function fetchDiscordChannelMessages(
  channelId: string,
  limit = 50
): Promise<{ ok: boolean; messages: DiscordChannelMessage[]; message?: string }> {
  const token = CONFIG.discordBotToken;
  if (!token || !channelId) {
    return { ok: false, messages: [], message: "Discord bot token atau channel ID kosong." };
  }

  try {
    const maxMessages = Math.max(1, Math.min(limit, 500));
    const messages: DiscordChannelMessage[] = [];
    let before: string | null = null;

    while (messages.length < maxMessages) {
      const pageLimit = Math.min(100, maxMessages - messages.length);
      const beforeParam = before ? `&before=${before}` : "";
      const res = await fetch(
        `${DISCORD_API}/channels/${channelId}/messages?limit=${pageLimit}${beforeParam}`,
        { headers: botHeaders(), signal: AbortSignal.timeout(20_000) }
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const hint = res.status === 403
          ? " Bot kemungkinan belum punya izin Read Message History / View Channel pada channel ini."
          : "";
        return {
          ok: false,
          messages: [],
          message: `Gagal membaca pesan channel Discord: ${res.status}${body ? ` ${body.slice(0, 200)}` : ""}.${hint}`,
        };
      }

      const page = (await res.json()) as DiscordChannelMessage[];
      if (page.length === 0) break;
      messages.push(...page);
      before = page[page.length - 1]?.id ?? null;
      if (page.length < pageLimit || !before) break;
    }

    return { ok: true, messages };
  } catch (e) {
    console.error("fetchDiscordChannelMessages error:", e);
    return {
      ok: false,
      messages: [],
      message: `Error membaca pesan channel Discord: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export async function fetchDiscordGuildMemberNames(userId: string): Promise<string[]> {
  const token = CONFIG.discordBotToken;
  const guildId = CONFIG.discordGuildId;
  if (!token || !guildId || !userId) return [];

  try {
    const res = await fetch(`${DISCORD_API}/guilds/${guildId}/members/${userId}`, {
      headers: botHeaders(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return [];

    const member = await res.json() as {
      nick?: string | null;
      user?: {
        username?: string | null;
        global_name?: string | null;
      };
    };

    return [member.nick, member.user?.username, member.user?.global_name]
      .filter((name): name is string => !!name?.trim());
  } catch {
    return [];
  }
}
