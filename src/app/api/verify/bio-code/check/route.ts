import { NextResponse } from "next/server";
import { clientIp, createRateLimiter } from "@/lib/rate-limit";
import { checkBioCode } from "@/lib/ownership";
import { signCasisPortalSession, attachCasisSessionCookie } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

const ipLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

/**
 * POST /api/verify/bio-code/check
 * Periksa bio Roblox terhadap tantangan aktif. Bila cocok: kepemilikan
 * terverifikasi, hak tertunda diterbitkan, sesi portal 12 jam dipasang.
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

    const result = await checkBioCode(robloxUsername);
    if (!result.ok) {
      return NextResponse.json({ ok: false, message: result.message }, { status: 400 });
    }

    const user = await prisma.user.findUnique({
      where: { id: result.userId },
      select: { sessionVersion: true },
    });
    const token = await signCasisPortalSession({
      userId: result.userId,
      robloxId: result.robloxId,
      sessionVersion: user?.sessionVersion ?? 1,
    });

    const response = NextResponse.json({
      ok: true,
      message:
        "Kepemilikan akun Roblox terverifikasi. Anda sekarang dapat mengambil PIN ujian dari dashboard.",
      username: result.username,
      discordBound: result.finalize.discordBound,
      roleAssigned: result.finalize.roleAssigned,
      roleError: result.finalize.roleError,
    });
    attachCasisSessionCookie(response, token);
    return response;
  } catch (error) {
    console.error("Bio-code check error:", error);
    return NextResponse.json(
      { ok: false, message: "Gagal memeriksa kode verifikasi." },
      { status: 500 }
    );
  }
}
