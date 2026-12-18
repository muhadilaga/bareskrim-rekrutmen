import { describe, expect, it, vi, beforeEach } from "vitest";

// Repair skema darurat P2022 (18 Des 2026): DDL idempoten objek
// migrasi Desember lewat koneksi aplikasi sendiri, digerbang
// admin key + frasa konfirmasi.

const { state, mockPrisma } = vi.hoisted(() => {
  const state: {
    columns: Array<{ table_name: string; column_name: string }>;
    indexes: Array<{ indexname: string }>;
    fks: Array<{ conname: string }>;
    executed: string[];
    failOn: string | null;
  } = {
    columns: [],
    indexes: [],
    fks: [],
    executed: [],
    failOn: null,
  };
  const mockPrisma = {
  $queryRawUnsafe: vi.fn(async (sql: string) => {
    if (sql.includes("information_schema.columns")) return state.columns;
    if (sql.includes("pg_indexes")) return state.indexes;
    if (sql.includes("pg_constraint")) return state.fks;
    if (sql.includes("COUNT(*)")) return [{ users: 42n, attendances: 37n }];
    return [];
  }),
  $executeRawUnsafe: vi.fn(async (sql: string) => {
    if (state.failOn && sql.includes(state.failOn)) {
      throw new Error("simulated DDL failure");
    }
    state.executed.push(sql);
    // Simulasikan efek DDL pada katalog mock.
    const addCol = sql.match(/ALTER TABLE "(\w+)" ADD COLUMN IF NOT EXISTS "(\w+)"/);
    if (addCol) state.columns.push({ table_name: addCol[1], column_name: addCol[2] });
    if (sql.includes('CREATE TABLE IF NOT EXISTS "OwnershipChallenge"')) {
      for (const c of ["id", "robloxId", "userId", "codeHash", "expiresAt", "attempts", "consumedAt", "createdAt"]) {
        state.columns.push({ table_name: "OwnershipChallenge", column_name: c });
      }
    }
    const idx = sql.match(/CREATE INDEX IF NOT EXISTS "(\w+)"/);
    if (idx) state.indexes.push({ indexname: idx[1] });
    if (sql.includes("OwnershipChallenge_userId_fkey")) {
      state.fks.push({ conname: "OwnershipChallenge_userId_fkey" });
    }
    return 0;
  }),
  };
  return { state, mockPrisma };
});

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/constants", () => ({ getAdminKey: () => "test-admin-key" }));
vi.mock("@/lib/audit", () => ({ logAdminAction: vi.fn(async () => undefined) }));
// Token repair produksi tidak diketahui tes — ganti validatornya
// dengan token tes yang diketahui, fungsi lain tetap asli.
vi.mock("@/lib/schema-repair", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/schema-repair")>();
  return {
    ...actual,
    isRepairTokenValid: (token: string | null | undefined) =>
      token === "test-repair-token",
  };
});

import {
  SCHEMA_REPAIR_CONFIRM,
  SCHEMA_REPAIR_STATEMENTS,
  runSchemaRepair,
  schemaRepairReport,
} from "@/lib/schema-repair";
import { GET, POST } from "@/app/api/admin/schema-repair/route";

function req(headers: Record<string, string> = {}, body?: unknown): Request {
  return new Request("http://localhost/api/admin/schema-repair", {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  state.columns = [];
  state.indexes = [];
  state.fks = [];
  state.executed = [];
  state.failOn = null;
  vi.clearAllMocks();
});

describe("schema-repair", () => {
  it("semua statement bersifat idempoten (IF NOT EXISTS / guard katalog)", () => {
    for (const statement of SCHEMA_REPAIR_STATEMENTS) {
      const guarded =
        statement.includes("IF NOT EXISTS") ||
        (statement.includes("DO $$") && statement.includes("pg_constraint"));
      expect(guarded, statement.slice(0, 60)).toBe(true);
    }
  });

  it("laporan drift menyebut kolom insiden yang hilang", async () => {
    const report = await schemaRepairReport();
    expect(report.missing).toContain("User.ownershipVerifiedAt");
    expect(report.missing).toContain("OwnershipChallenge.id");
    expect(report.missing).toContain("fk:OwnershipChallenge_userId_fkey");
    expect(report.counts).toEqual({ users: 42, attendances: 37 });
  });

  it("repair menutup seluruh drift migrasi Desember", async () => {
    const result = await runSchemaRepair();
    expect(result.executed).toBe(SCHEMA_REPAIR_STATEMENTS.length);
    expect(result.before.missing.length).toBeGreaterThan(0);
    expect(result.after.missing).toEqual([]);
  });

  it("repair berhenti dan melempar pada statement yang gagal", async () => {
    state.failOn = "ownershipVerifiedAt";
    await expect(runSchemaRepair()).rejects.toThrow("simulated DDL failure");
    expect(state.executed.length).toBeLessThan(SCHEMA_REPAIR_STATEMENTS.length);
  });

  it("route menolak tanpa admin key dan tanpa frasa konfirmasi", async () => {
    expect((await GET(req())).status).toBe(401);
    expect((await POST(req({}, { confirm: SCHEMA_REPAIR_CONFIRM }))).status).toBe(401);
    expect(
      (await POST(req({ "x-admin-key": "test-admin-key" }, { confirm: "salah" }))).status
    ).toBe(400);
    expect(state.executed).toEqual([]);
  });

  it("route POST dengan gerbang lengkap menjalankan repair", async () => {
    const res = await POST(
      req({ "x-admin-key": "test-admin-key" }, { confirm: SCHEMA_REPAIR_CONFIRM })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.after.missing).toEqual([]);
  });

  it("route menerima token repair satu kali sebagai alternatif admin key", async () => {
    const res = await POST(
      req({ "x-repair-token": "test-repair-token" }, { confirm: SCHEMA_REPAIR_CONFIRM })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.after.missing).toEqual([]);
  });

  it("route menolak token repair yang salah dan token tanpa frasa konfirmasi", async () => {
    expect(
      (await POST(req({ "x-repair-token": "token-ngawur" }, { confirm: SCHEMA_REPAIR_CONFIRM })))
        .status
    ).toBe(401);
    expect(
      (await POST(req({ "x-repair-token": "test-repair-token" }, { confirm: "salah" }))).status
    ).toBe(400);
    expect((await GET(req({ "x-repair-token": "token-ngawur" }))).status).toBe(401);
    expect(state.executed).toEqual([]);
  });
});
