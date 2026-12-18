import { NextResponse } from "next/server";
import { getAdminKey } from "@/lib/constants";
import { logAdminAction } from "@/lib/audit";
import {
  SCHEMA_REPAIR_CONFIRM,
  runSchemaRepair,
  schemaRepairReport,
} from "@/lib/schema-repair";
import { isRepairTokenValid } from "@/lib/repair-token";

// Endpoint repair skema darurat insiden P2022 (18 Des 2026).
// GET  = laporan drift read-only objek migrasi Desember.
// POST = jalankan DDL idempoten; wajib admin key ATAU token
//        repair satu kali (x-repair-token, hash tertanam),
//        plus body { "confirm": "REPAIR_FASE1_SCHEMA" }.
// Hapus endpoint ini setelah jalur absensi terbukti pulih.

export const dynamic = "force-dynamic";

async function isAuthorized(req: Request): Promise<boolean> {
  const adminKey = req.headers.get("x-admin-key");
  if (!!adminKey && adminKey === getAdminKey()) return true;
  // Alternatif satu kali: token repair agen (hash tertanam di
  // repair-token.ts); mati bersama endpoint pada cleanup.
  return isRepairTokenValid(req.headers.get("x-repair-token"));
}

export async function GET(req: Request) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
  }
  try {
    const report = await schemaRepairReport();
    return NextResponse.json({ ok: true, report });
  } catch (err) {
    console.error("Schema repair report error:", err);
    return NextResponse.json(
      { ok: false, message: "Laporan drift gagal dibaca." },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  if (!(await isAuthorized(req))) {
    return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
  }
  const body = await req.json().catch(() => ({}));
  if (body?.confirm !== SCHEMA_REPAIR_CONFIRM) {
    return NextResponse.json(
      { ok: false, message: "Frasa konfirmasi tidak cocok." },
      { status: 400 }
    );
  }
  try {
    const result = await runSchemaRepair();
    await logAdminAction({
      action: "SCHEMA_REPAIR_FASE1",
      target: "database",
      detail: {
        executed: result.executed,
        missingBefore: result.before.missing,
        missingAfter: result.after.missing,
        counts: result.after.counts,
      },
    });
    return NextResponse.json({ ok: result.after.missing.length === 0, ...result });
  } catch (err) {
    console.error("Schema repair error:", err);
    return NextResponse.json(
      { ok: false, message: "Repair skema gagal di tengah jalan; periksa log server." },
      { status: 500 }
    );
  }
}
