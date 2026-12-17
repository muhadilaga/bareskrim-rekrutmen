import { beforeEach, describe, expect, it, vi } from "vitest";

// ============================================================================
// Perbaikan 17 Des 2026 — /api/health tersaji basi dari prerender build.
//
// Penyebab: route GET health tidak menyatakan `dynamic = "force-dynamic"`,
// sehingga Next.js me-prerender-nya saat build. Akibatnya timestamp membeku
// di waktu deploy (terbukti: timestamp 15 Des disajikan 17 Des dengan
// X-Vercel-Cache: PRERENDER) dan `database: true` adalah hasil cek saat
// build — health tidak pernah benar-benar mengecek database saat dipanggil,
// sehingga tidak bisa dipakai memverifikasi deploy.
//
// Perbaikan: `force-dynamic` + header Cache-Control: no-store, supaya setiap
// panggilan mengevaluasi cek database secara live.
// ============================================================================

const queryRaw = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: { $queryRaw: (...args: unknown[]) => queryRaw(...args) },
}));

import * as healthRoute from "@/app/api/health/route";

describe("GET /api/health — evaluasi live, bukan prerender", () => {
  beforeEach(() => {
    queryRaw.mockReset();
  });

  it("route dinyatakan force-dynamic", () => {
    expect(healthRoute.dynamic).toBe("force-dynamic");
  });

  it("database sehat → 200 healthy + Cache-Control no-store, cek DB benar-benar jalan", async () => {
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);

    const res = await healthRoute.GET();
    const body = await res.json();

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.status).toBe("healthy");
    expect(body.checks.database).toBe(true);
  });

  it("database gagal → 503 unhealthy, bukan healthy basi", async () => {
    queryRaw.mockRejectedValue(new Error("connection refused"));

    const res = await healthRoute.GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.status).toBe("unhealthy");
    expect(body.checks.database).toBe(false);
  });

  it("timestamp dievaluasi per panggilan", async () => {
    queryRaw.mockResolvedValue([{ "?column?": 1 }]);

    const first = await (await healthRoute.GET()).json();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await (await healthRoute.GET()).json();

    expect(second.checks.timestamp >= first.checks.timestamp).toBe(true);
    expect(second.checks.timestamp).not.toBe("2026-12-15T02:04:44.415Z");
  });
});
