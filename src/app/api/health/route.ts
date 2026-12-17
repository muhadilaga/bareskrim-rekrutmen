import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

// Health harus selalu dievaluasi live per request. Tanpa ini route GET
// di-prerender saat build: timestamp membeku di waktu deploy dan status
// database yang dilaporkan adalah status saat build, bukan saat dicek
// (terbukti 17 Des 2026 — /api/health menyajikan timestamp 15 Des dengan
// X-Vercel-Cache: PRERENDER, sehingga tidak bisa dipakai memverifikasi
// deploy maupun kesehatan database).
export const dynamic = "force-dynamic";

export async function GET() {
  const checks = {
    database: false,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    env: process.env.NODE_ENV,
  };

  try {
    await prisma.$queryRaw`SELECT 1`;
    checks.database = true;
  } catch {
    checks.database = false;
  }

  const healthy = checks.database;
  const status = healthy ? 200 : 503;

  return NextResponse.json(
    {
      status: healthy ? "healthy" : "unhealthy",
      checks,
    },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}