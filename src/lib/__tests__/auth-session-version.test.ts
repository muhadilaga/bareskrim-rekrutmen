import { describe, expect, it, vi, beforeEach } from "vitest";
import { SignJWT } from "jose";

// Fase 1: sessionVersion (sv) mencabut sesi lama; sesi casis hanya untuk
// user yang kepemilikannya terverifikasi (ownershipVerifiedAt terisi).

const cookieJar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: () => ({
    get: (name: string) => (cookieJar.has(name) ? { value: cookieJar.get(name)! } : undefined),
    set: (name: string, value: string) => {
      cookieJar.set(name, value);
    },
  }),
}));

const state: { user: Record<string, unknown> | null } = { user: null };
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => state.user),
      update: vi.fn(async () => ({})),
    },
  },
}));

const TEST_SECRET = "test-jwt-secret-session-version-0123456789";
process.env.JWT_SECRET = TEST_SECRET;

const { getSessionUser, signTrustedSession, signCasisPortalSession } = await import("@/lib/auth");

function reqWithCookie(token: string): Request {
  return new Request("http://localhost/api/test", {
    headers: { cookie: `brk_token=${token}` },
  });
}

async function signRaw(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 7200)
    .sign(new TextEncoder().encode(TEST_SECRET));
}

beforeEach(() => {
  cookieJar.clear();
  state.user = {
    id: "user-1",
    robloxId: 123n,
    username: "CasisSatu",
    displayName: "Casis Satu",
    discordUsername: null,
    deletedAt: null,
    sessionVersion: 3,
    ownershipVerifiedAt: new Date("2026-01-05T00:00:00.000Z"),
    verificationMethod: "ROBLOX_OIDC",
  };
});

describe("sessionVersion", () => {
  it("token dengan sv cocok diterima", async () => {
    const token = await signCasisPortalSession({ userId: "user-1", robloxId: 123, sessionVersion: 3 });
    const user = await getSessionUser(reqWithCookie(token));
    expect(user?.id).toBe("user-1");
  });

  it("token sv lama (sebelum revoke) ditolak", async () => {
    const token = await signCasisPortalSession({ userId: "user-1", robloxId: 123, sessionVersion: 2 });
    expect(await getSessionUser(reqWithCookie(token))).toBeNull();
  });

  it("token tanpa sv ditolak (token lama pra-Fase 1)", async () => {
    const token = await signRaw({
      userId: "user-1",
      robloxId: 123,
      authVersion: 2,
      authMethod: "ROBLOX_OIDC",
      isOwnershipVerified: true,
    });
    expect(await getSessionUser(reqWithCookie(token))).toBeNull();
  });

  it("signTrustedSession menyematkan sv dari sessionVersion payload", async () => {
    const token = await signTrustedSession({ userId: "user-1", robloxId: 123, sessionVersion: 3 });
    const user = await getSessionUser(reqWithCookie(token));
    expect(user?.id).toBe("user-1");
  });
});

describe("gerbang ownershipVerifiedAt", () => {
  it("user belum terverifikasi kepemilikan tidak mendapat sesi", async () => {
    state.user = { ...(state.user as object), ownershipVerifiedAt: null, verificationMethod: null };
    const token = await signCasisPortalSession({ userId: "user-1", robloxId: 123, sessionVersion: 3 });
    expect(await getSessionUser(reqWithCookie(token))).toBeNull();
  });

  it("user terhapus tidak mendapat sesi", async () => {
    state.user = { ...(state.user as object), deletedAt: new Date() };
    const token = await signCasisPortalSession({ userId: "user-1", robloxId: 123, sessionVersion: 3 });
    expect(await getSessionUser(reqWithCookie(token))).toBeNull();
  });
});
