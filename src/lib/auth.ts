import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { cookies } from "next/headers";
import type { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getJwtSecret } from "@/lib/constants";

const COOKIE_NAME = "brk_token";

function getSecret(): Uint8Array {
  const secret = getJwtSecret();
  if (!secret || secret.length < 32) {
    throw new Error("JWT_SECRET wajib diisi minimal 32 karakter (lihat .env)");
  }
  return new TextEncoder().encode(secret);
}

export interface SessionPayload extends JWTPayload {
  userId: string;
  robloxId: number;
  // Klaim trust v2 — HANYA diterbitkan setelah verifikasi Roblox OIDC.
  // JWT tanpa klaim ini (legacy) DITOLAK oleh seluruh pembaca sesi.
  authVersion?: number;
  authMethod?: string;
  isOwnershipVerified?: boolean;
  // Fase 1: versi sesi user saat token diterbitkan. getSessionUser menolak
  // token yang `sv`-nya tidak sama dengan User.sessionVersion saat ini,
  // sehingga admin bisa mencabut sesi per-user dengan menaikkan versinya.
  sv?: number;
}

/** Predikat trusted: authVersion=2 + (ROBLOX_OIDC atau CASIS_PORTAL) + ownership verified. */
export function isTrustedSession(payload: SessionPayload | null | undefined): boolean {
  return (
    !!payload &&
    payload.authVersion === 2 &&
    (payload.authMethod === "ROBLOX_OIDC" || payload.authMethod === "CASIS_PORTAL") &&
    payload.isOwnershipVerified === true
  );
}

// CATATAN (TASK 03L.2B.1): penandatangan legacy (signSession) dan penerbit
// cookie legacy (createSessionCookie) DIHAPUS dari modul ini. Jalur penerbitan
// sesi resmi adalah signTrustedSession (OAuth) dan signCasisPortalSession (Portal Casis).

/** Masa berlaku sesi portal terverifikasi (keputusan Fase 1: 12 jam). */
export const CASIS_PORTAL_SESSION_SECONDS = 60 * 60 * 12;

/** Sesi TRUSTED v2 — HANYA dipanggil setelah verifikasi Roblox OIDC sukses. */
export async function signTrustedSession(payload: {
  userId: string;
  robloxId: number;
  sessionVersion?: number;
}): Promise<string> {
  return new SignJWT({
    userId: payload.userId,
    robloxId: payload.robloxId,
    authVersion: 2,
    authMethod: "ROBLOX_OIDC",
    isOwnershipVerified: true,
    sv: payload.sessionVersion ?? 1,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(getSecret());
}

/**
 * Sesi Portal Casis v2 — HANYA diterbitkan setelah kepemilikan akun Roblox
 * terbukti (OAuth OIDC / bio-code / verifikasi PIN atas PIN yang diterbitkan
 * pasca-verifikasi). Absensi publik tanpa verifikasi TIDAK boleh memanggil
 * fungsi ini (Fase 1 K-1). Masa berlaku 12 jam.
 */
export async function signCasisPortalSession(payload: {
  userId: string;
  robloxId?: number;
  sessionVersion?: number;
}): Promise<string> {
  return new SignJWT({
    userId: payload.userId,
    robloxId: payload.robloxId ?? 0,
    authVersion: 2,
    authMethod: "CASIS_PORTAL",
    isOwnershipVerified: true,
    sv: payload.sessionVersion ?? 1,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(getSecret());
}

// Verifikasi payload JWT — INTERNAL ONLY (bukan jalur otorisasi).
async function verifyTokenPayload(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret());
    if (typeof payload.userId !== "string") return null;
    return payload as SessionPayload;
  } catch {
    return null;
  }
}

/** Verifikasi + syaratkan klaim trusted v2. Legacy JWT -> null. */
export async function verifyTrustedSessionToken(token: string): Promise<SessionPayload | null> {
  const payload = await verifyTokenPayload(token);
  return isTrustedSession(payload) ? payload : null;
}

/** Cookie sesi TRUSTED — hanya untuk hasil verifikasi Roblox OIDC. */
export async function createTrustedSessionCookie(
  userId: string,
  robloxId: number,
  sessionVersion?: number
): Promise<void> {
  const token = await signTrustedSession({ userId, robloxId, sessionVersion });
  cookies().set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 2,
  });
}

/**
 * Pasang cookie sesi casis portal ke NextResponse. SATU-SATUNYA jalur
 * penerbitan cookie sesi casis (minor 8): maxAge selalu = masa berlaku JWT.
 */
export function attachCasisSessionCookie(response: NextResponse, token: string): void {
  response.cookies.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: CASIS_PORTAL_SESSION_SECONDS, // 12 jam = exp JWT
  });
}

/** Cookie sesi CASIS_PORTAL langsung via next/headers cookies(). */
export async function createCasisPortalSessionCookie(
  userId: string,
  robloxId?: number,
  sessionVersion?: number
): Promise<string> {
  const token = await signCasisPortalSession({ userId, robloxId, sessionVersion });
  cookies().set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: CASIS_PORTAL_SESSION_SECONDS, // 12 jam = exp JWT
  });
  return token;
}

export async function destroySessionCookie(): Promise<void> {
  cookies().set(COOKIE_NAME, "", { httpOnly: true, path: "/", maxAge: 0 });
}

// Parse token dari raw Cookie header (fallback untuk fetch yang tidak kirim cookie via cookies())
function parseTokenFromHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.split("; ").find((c) => c.startsWith(`${COOKIE_NAME}=`));
  if (!match) return null;
  return match.slice(COOKIE_NAME.length + 1);
}

// Ambil user dari cookie. Menerima optional raw Request untuk fallback.
// FAIL-CLOSED (TASK 03L.2B.1): HANYA sesi trusted v2 (hasil Roblox OIDC)
// yang diterima. Tidak ada opsi untuk melonggarkan kontrak ini — JWT legacy
// tanpa klaim trusted otomatis menghasilkan null.
export async function getSessionUser(req?: Request) {
  // 1) Coba via next/headers cookies() (server component / navigation)
  let token: string | null = cookies().get(COOKIE_NAME)?.value ?? null;

  // 2) Fallback: baca dari raw request header (client-side fetch)
  if (!token && req) {
    token = parseTokenFromHeader(req.headers.get("cookie"));
  }

  if (!token) {
    // Catatan keamanan: JANGAN mencetak isi cookie/token ke log.
    console.log(`[Auth] No session token found. hasReq=${!!req}`);
    return null;
  }
  const payload = await verifyTrustedSessionToken(token);
  if (!payload) return null;
  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user || user.deletedAt) return null;
  // Fase 1: pencabutan sesi per-user. Token tanpa klaim `sv` (pra-Fase 1)
  // atau dengan versi lama ditolak — rotasi JWT_SECRET Fase 0 sudah
  // mematikan token lama, ini lapisan pencabutan berikutnya.
  if (typeof payload.sv !== "number" || payload.sv !== user.sessionVersion) {
    return null;
  }
  // Sesi portal hanya sah bila kepemilikan benar-benar terverifikasi di DB
  // (klaim JWT saja tidak cukup). Sesi OIDC menandai ownershipVerifiedAt
  // pada callback, jadi kedua jalur konsisten.
  if (!user.ownershipVerifiedAt) return null;
  return user;
}

export const SESSION_COOKIE = COOKIE_NAME;

/** Kepemilikan akun Roblox terbukti (OAuth OIDC / bio-code / staf manual). */
export function isOwnershipVerified(user: { ownershipVerifiedAt?: Date | null } | null | undefined): boolean {
  return !!user?.ownershipVerifiedAt;
}

/**
 * Cabut semua sesi seorang user: naikkan sessionVersion sehingga seluruh
 * JWT lama (klaim `sv` lama) ditolak getSessionUser. Dipakai admin untuk
 * akun yang dicurigai terimpersonasi.
 */
export async function revokeUserSessions(userId: string): Promise<number> {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { sessionVersion: { increment: 1 } },
    select: { sessionVersion: true },
  });
  return updated.sessionVersion;
}
