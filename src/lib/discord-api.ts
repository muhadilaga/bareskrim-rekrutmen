// ============================================================
// Discord REST API Helper - Assign & Check Role langsung
// dari server tanpa bot server terpisah.
// ============================================================

import { CONFIG, getSettings } from "@/lib/constants";
import { getEffectiveSettings } from "@/lib/runtime-settings";

const DISCORD_API = "https://discord.com/api/v10";

// Satu sumber config Discord (M-8): env + RuntimeSetting (Admin Panel),
// sama seperti diagnostics. Bila tabel RuntimeSetting belum tersedia,
// fallback ke env saja (getSettings) agar jalur role tidak mati total.
export interface DiscordConfig {
  token: string;
  guildId: string;
  tahapAkademikRoleId: string;
  tahapInterviewRoleId: string;
}

export async function getDiscordConfig(): Promise<DiscordConfig> {
  try {
    const s = await getEffectiveSettings();
    return {
      token: s.discordBotToken ?? "",
      guildId: s.discordGuildId ?? "",
      tahapAkademikRoleId: s.tahapAkademikRoleId ?? "",
      tahapInterviewRoleId: s.tahapInterviewRoleId ?? "",
    };
  } catch {
    const s = getSettings();
    return {
      token: s.discordBotToken ?? "",
      guildId: s.discordGuildId ?? "",
      tahapAkademikRoleId: s.tahapAkademikRoleId ?? "",
      tahapInterviewRoleId: s.tahapInterviewRoleId ?? "",
    };
  }
}

function botHeaders(token: string = CONFIG.discordBotToken) {
  return {
    Authorization: `Bot ${token}`,
    "Content-Type": "application/json",
  };
}

// ------------------------------------------------------------
// Fetch Discord dengan retry terbatas: 429 (hormati Retry-After),
// 5xx, dan error jaringan/timeout dicoba ulang maks 3x dengan jeda.
// 4xx lain (403/404) bersifat permanen — tidak di-retry.
// ------------------------------------------------------------
export type DiscordErrorKind = "transient" | "permanent" | "config" | "not_in_guild" | "not_found";

export interface DiscordFetchResult {
  ok: boolean;
  status: number;
  body: unknown;
  errorKind?: DiscordErrorKind;
  message?: string;
  attempts: number;
}

const DISCORD_MAX_ATTEMPTS = 3;

function retryDelayMs(res: Response | null, attempt: number): number {
  const retryAfter = res?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 10_000);
    }
  }
  return Math.min(500 * 2 ** (attempt - 1), 4_000);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function discordFetch(
  path: string,
  init: RequestInit & { token: string }
): Promise<DiscordFetchResult> {
  const { token, ...rest } = init;
  let lastMessage = "Discord API tidak merespons.";
  for (let attempt = 1; attempt <= DISCORD_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${DISCORD_API}${path}`, {
        ...rest,
        headers: { ...botHeaders(token), ...(rest.headers ?? {}) },
        signal: AbortSignal.timeout(20_000),
      });
      const body = res.status === 204 ? null : await res.json().catch(() => ({}));
      if (res.ok) {
        return { ok: true, status: res.status, body, attempts: attempt };
      }
      const detail =
        body && typeof body === "object" && "message" in body
          ? String((body as { message?: unknown }).message)
          : "";
      lastMessage = `Discord API ${res.status}${detail ? `: ${detail}` : ""}`;
      const transient = res.status === 429 || res.status >= 500;
      if (!transient || attempt === DISCORD_MAX_ATTEMPTS) {
        return {
          ok: false,
          status: res.status,
          body,
          errorKind: transient ? "transient" : res.status === 404 ? "not_found" : "permanent",
          message: lastMessage,
          attempts: attempt,
        };
      }
      await sleep(retryDelayMs(res, attempt));
    } catch (e) {
      lastMessage = `Error jaringan Discord: ${e instanceof Error ? e.message : String(e)}`;
      if (attempt === DISCORD_MAX_ATTEMPTS) {
        return { ok: false, status: 0, body: null, errorKind: "transient", message: lastMessage, attempts: attempt };
      }
      await sleep(retryDelayMs(null, attempt));
    }
  }
  return { ok: false, status: 0, body: null, errorKind: "transient", message: lastMessage, attempts: DISCORD_MAX_ATTEMPTS };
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
  // Legacy nama#1234: sufiks discriminator dibuang — Discord modern tidak
  // memakai discriminator; yang dicocokkan adalah username-nya (P4).
  const legacy = clean.match(/^(.{2,32})#\d{4}$/);
  if (legacy) {
    const username = legacy[1].trim().toLowerCase();
    if (/^[a-z0-9._]{2,32}$/.test(username)) {
      return { ok: true, value: username, kind: "legacy" };
    }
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
// Sufiks legacy #dddd dibuang sebelum pencocokan (P4). Hasil rinci
// membedakan "belum join guild" dari "username tidak ditemukan" dan
// kegagalan API, agar staf/casis tahu tindak lanjutnya.
export type ResolveDiscordResult =
  | { ok: true; member: { id: string; username: string } }
  | { ok: false; errorKind: DiscordErrorKind; message: string };

export async function resolveDiscordMemberDetailed(
  username: string,
  cfg?: DiscordConfig
): Promise<ResolveDiscordResult> {
  const config = cfg ?? (await getDiscordConfig());
  const clean = (username ?? "").trim().replace(/^@+/, "").replace(/#\d{4}$/, "");
  if (!clean) {
    return { ok: false, errorKind: "not_found", message: "Username Discord kosong." };
  }
  if (!config.token || !config.guildId) {
    return {
      ok: false,
      errorKind: "config",
      message: "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).",
    };
  }

  // Snowflake ID: fetch member langsung — 404 berarti belum join guild.
  if (/^\d{17,20}$/.test(clean)) {
    const res = await discordFetch(`/guilds/${config.guildId}/members/${clean}`, {
      token: config.token,
    });
    if (res.ok) {
      const member = res.body as { user: { id: string; username: string } };
      return { ok: true, member: { id: member.user.id, username: member.user.username } };
    }
    if (res.status === 404) {
      return {
        ok: false,
        errorKind: "not_in_guild",
        message: "Akun Discord belum bergabung ke server Pusdik. Gabung dulu ke server Discord, lalu coba lagi.",
      };
    }
    return { ok: false, errorKind: res.errorKind ?? "permanent", message: res.message ?? "Gagal membaca member Discord." };
  }

  const search = await discordFetch(
    `/guilds/${config.guildId}/members/search?query=${encodeURIComponent(clean)}&limit=10`,
    { token: config.token }
  );
  if (!search.ok) {
    return {
      ok: false,
      errorKind: search.errorKind ?? "permanent",
      message: search.message ?? "Gagal mencari member Discord.",
    };
  }
  const members = (search.body ?? []) as Array<{
    nick?: string | null;
    user: { id: string; username: string; discriminator?: string };
  }>;
  const match = members.find((m) => m.user.username.toLowerCase() === clean.toLowerCase());
  if (match) {
    return { ok: true, member: { id: match.user.id, username: match.user.username } };
  }
  return {
    ok: false,
    errorKind: "not_in_guild",
    message:
      "Username Discord tidak ditemukan di server Pusdik. Pastikan username persis sama dan Anda sudah bergabung ke server Discord.",
  };
}

export async function resolveDiscordMemberExact(
  username: string
): Promise<{ id: string; username: string } | null> {
  const result = await resolveDiscordMemberDetailed(username);
  return result.ok ? result.member : null;
}

// Nama lama dipertahankan untuk pemanggil internal; perilakunya kini eksak.
async function resolveDiscordUser(
  username: string
): Promise<{ id: string; username: string } | null> {
  return resolveDiscordMemberExact(username);
}

function roleIdFromConfig(cfg: DiscordConfig, roleName: string): string | null {
  if (roleName === "Tahap Akademik" && cfg.tahapAkademikRoleId) return cfg.tahapAkademikRoleId;
  if (roleName === "Tahap Interview" && cfg.tahapInterviewRoleId) return cfg.tahapInterviewRoleId;
  return null;
}

async function resolveRoleId(
  cfg: DiscordConfig,
  roleName: string
): Promise<{ roleId: string | null; errorKind?: DiscordErrorKind; message?: string }> {
  const configured = roleIdFromConfig(cfg, roleName);
  if (configured) return { roleId: configured };

  const res = await discordFetch(`/guilds/${cfg.guildId}/roles`, { token: cfg.token });
  if (!res.ok) {
    return { roleId: null, errorKind: res.errorKind, message: res.message };
  }
  const roles = (res.body ?? []) as Array<{ id: string; name: string }>;
  const found = roles.find((r) => r.name.toLowerCase() === roleName.toLowerCase());
  if (!found) {
    return {
      roleId: null,
      errorKind: "config",
      message: `Role "${roleName}" tidak ditemukan. Isi TAHAP_AKADEMIK_ROLE_ID/TAHAP_INTERVIEW_ROLE_ID atau pastikan nama role di Discord sama persis.`,
    };
  }
  return { roleId: found.id };
}

async function assignRoleToResolvedUser(
  cfg: DiscordConfig,
  userId: string,
  roleId: string
): Promise<{ ok: boolean; message: string; errorKind?: DiscordErrorKind }> {
  const res = await discordFetch(`/guilds/${cfg.guildId}/members/${userId}/roles/${roleId}`, {
    token: cfg.token,
    method: "PUT",
  });
  if (res.ok) return { ok: true, message: "Role berhasil diberikan." };
  if (res.status === 404) {
    return {
      ok: false,
      errorKind: "not_in_guild",
      message: "Akun Discord belum bergabung ke server Pusdik. Gabung dulu ke server Discord, lalu coba lagi.",
    };
  }
  return {
    ok: false,
    errorKind: res.errorKind,
    message: `Gagal assign role: ${res.message ?? res.status}`,
  };
}

async function updateNicknameByUserId(
  cfg: DiscordConfig,
  userId: string,
  nickname: string
): Promise<{ ok: boolean; message: string }> {
  const safeNickname = nickname.trim().slice(0, 32);
  if (!safeNickname) {
    return { ok: false, message: "Nickname kosong." };
  }
  const res = await discordFetch(`/guilds/${cfg.guildId}/members/${userId}`, {
    token: cfg.token,
    method: "PATCH",
    body: JSON.stringify({ nick: safeNickname }),
  });
  if (res.ok) return { ok: true, message: "Nickname berhasil diubah." };
  return { ok: false, message: `Gagal ubah nickname: ${res.message ?? res.status}` };
}

export interface AssignRoleResult {
  ok: boolean;
  message: string;
  nicknameOk: boolean;
  nicknameMessage?: string;
  errorKind?: DiscordErrorKind;
  discordUserId?: string;
}

export async function assignDiscordRoleAndNickname(
  username: string,
  roleName: string,
  nickname: string
): Promise<AssignRoleResult> {
  const cfg = await getDiscordConfig();
  if (!cfg.token || !cfg.guildId) {
    return {
      ok: false,
      errorKind: "config",
      message: "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).",
      nicknameOk: false,
    };
  }

  const role = await resolveRoleId(cfg, roleName);
  if (!role.roleId) {
    return { ok: false, errorKind: role.errorKind ?? "config", message: role.message ?? `Role "${roleName}" tidak ditemukan.`, nicknameOk: false };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) {
    return { ok: false, errorKind: resolved.errorKind, message: resolved.message, nicknameOk: false };
  }

  const roleResult = await assignRoleToResolvedUser(cfg, resolved.member.id, role.roleId);
  if (!roleResult.ok) {
    return { ok: false, errorKind: roleResult.errorKind, message: roleResult.message, nicknameOk: false, discordUserId: resolved.member.id };
  }

  const nickResult = await updateNicknameByUserId(cfg, resolved.member.id, nickname);
  return {
    ok: true,
    message: roleResult.message,
    nicknameOk: nickResult.ok,
    nicknameMessage: nickResult.ok ? undefined : nickResult.message,
    discordUserId: resolved.member.id,
  };
}

// Assign role ke user Discord
export async function assignDiscordRole(
  username: string,
  roleName: string
): Promise<{ ok: boolean; message: string; errorKind?: DiscordErrorKind }> {
  const cfg = await getDiscordConfig();
  if (!cfg.token || !cfg.guildId) {
    return {
      ok: false,
      errorKind: "config",
      message: "Discord bot belum dikonfigurasi (DISCORD_BOT_TOKEN, DISCORD_GUILD_ID).",
    };
  }

  const role = await resolveRoleId(cfg, roleName);
  if (!role.roleId) {
    return {
      ok: false,
      errorKind: role.errorKind ?? "config",
      message: role.message ?? `Role "${roleName}" tidak ditemukan.`,
    };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) {
    return { ok: false, errorKind: resolved.errorKind, message: resolved.message };
  }

  return assignRoleToResolvedUser(cfg, resolved.member.id, role.roleId);
}

// Assign role ke user Discord (by role ID)
export async function assignDiscordRoleById(
  username: string,
  roleId: string
): Promise<{ ok: boolean; message: string; errorKind?: DiscordErrorKind }> {
  const cfg = await getDiscordConfig();
  if (!cfg.token || !cfg.guildId || !roleId) {
    return {
      ok: false,
      errorKind: "config",
      message: "Discord bot belum dikonfigurasi atau roleId kosong.",
    };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) {
    return { ok: false, errorKind: resolved.errorKind, message: resolved.message };
  }

  return assignRoleToResolvedUser(cfg, resolved.member.id, roleId);
}

// Cek apakah user punya role tertentu
export async function checkDiscordRole(
  username: string,
  roleName: string
): Promise<{ ok: boolean; hasRole: boolean }> {
  const cfg = await getDiscordConfig();
  const roleId = roleIdFromConfig(cfg, roleName);

  if (!cfg.token || !cfg.guildId || !roleId) {
    // Bot belum dikonfigurasi, skip check (jangan blokir user)
    return { ok: false, hasRole: false };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) return { ok: false, hasRole: false };

  const res = await discordFetch(`/guilds/${cfg.guildId}/members/${resolved.member.id}`, {
    token: cfg.token,
  });
  if (!res.ok) return { ok: false, hasRole: false };

  const member = res.body as { roles?: string[] };
  const hasRole = member.roles?.includes(roleId) ?? false;
  return { ok: true, hasRole };
}

export async function updateDiscordNickname(
  username: string,
  nickname: string
): Promise<{ ok: boolean; message: string }> {
  const cfg = await getDiscordConfig();

  if (!cfg.token || !cfg.guildId) {
    return { ok: false, message: "Discord bot belum dikonfigurasi." };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) {
    return { ok: false, message: resolved.message };
  }

  return updateNicknameByUserId(cfg, resolved.member.id, nickname);
}

// Hapus role dari user Discord (by role ID)
export async function removeDiscordRoleById(
  username: string,
  roleId: string
): Promise<{ ok: boolean; message: string }> {
  const cfg = await getDiscordConfig();

  if (!cfg.token || !cfg.guildId || !roleId) {
    return { ok: false, message: "Discord bot belum dikonfigurasi atau roleId kosong." };
  }

  const resolved = await resolveDiscordMemberDetailed(username, cfg);
  if (!resolved.ok) {
    return { ok: false, message: resolved.message };
  }

  const res = await discordFetch(
    `/guilds/${cfg.guildId}/members/${resolved.member.id}/roles/${roleId}`,
    { token: cfg.token, method: "DELETE" }
  );
  if (res.ok) {
    return { ok: true, message: "Role berhasil dilepas." };
  }
  return { ok: false, message: `Gagal melepas role: ${res.message ?? res.status}` };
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
