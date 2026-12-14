import { NextResponse } from "next/server";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";
import { issueBioCode } from "@/lib/ownership";

export const dynamic = "force-dynamic";

const ipLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });
const userLimiter = createRateLimiter({ windowMs: 60_000, max: 3 });

/**
 * POST /api/verify/bio-code
 * Terbitkan kode verifikasi kepemilikan untuk ditempel di bio Roblox.
 * Kode hanya membuktikan apa pun bila ditempel oleh pemilik akun —
 * menampilkannya ke peminta aman.
 */
export async function POST(req: Request) {
  const limited = ipLimiter.check(clientIp(req));
  if (!limited.ok) {
    return NextResponse.json(
      { ok: false, message: "Terlalu banyak percobaan. Coba lagi nanti." },
      { status: 429 }
    );
  }
  try {
    const body = await req.json().catch(() => ({}));
    const robloxUsername =
      typeof body.robloxUsername === "string" ? body.robloxUsername.trim() : "";
    if (!robloxUsername) {
      return NextResponse.json(
        { ok: false, message: "Username Roblox wajib diisi." },
        { status: 400 }
      );
    }
    const perUser = userLimiter.check(robloxUsername.toLowerCase());
    if (!perUser.ok) {
      return NextResponse.json(
        { ok: false, message: "Terlalu banyak permintaan kode untuk username ini. Coba lagi nanti." },
        { status: 429 }
      );
    }

    const result = await issueBioCode(robloxUsername);
    if (!result.ok) {
      return NextResponse.json({ ok: false, message: result.message }, { status: 404 });
    }

    return NextResponse.json({
      ok: true,
      code: result.code,
      expiresAt: result.expiresAt.toISOString(),
      username: result.username,
      message:
        "Tempel kode ini di deskripsi (bio) profil Roblox Anda, simpan, lalu tekan tombol periksa. Kode berlaku 15 menit.",
    });
  } catch (error) {
    console.error("Bio-code issue error:", error);
    return NextResponse.json(
      { ok: false, message: "Gagal menerbitkan kode verifikasi." },
      { status: 500 }
    );
  }
}
