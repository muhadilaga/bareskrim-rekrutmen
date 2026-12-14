import { describe, expect, it, beforeAll, afterAll } from "vitest";
import {
  evaluatePinAttempt,
  generateRandomExamPin,
  hashExamPin,
  EXAM_PIN_MAX_ATTEMPTS,
  EXAM_PIN_LOCK_MS,
  type PinAttemptState,
} from "@/lib/exam-pin";

// Fase 1 (M-5): PIN acak ter-hash + lockout di DB. evaluatePinAttempt murni.

const savedSecret = process.env.JWT_SECRET;
const savedPepper = process.env.PIN_PEPPER;

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-for-exam-pin-0123456789";
  delete process.env.PIN_PEPPER;
});
afterAll(() => {
  if (savedSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedSecret;
  if (savedPepper === undefined) delete process.env.PIN_PEPPER;
  else process.env.PIN_PEPPER = savedPepper;
});

const now = new Date("2026-12-14T10:00:00.000Z");
const GOOD = () => hashExamPin("user-1", "ep-1", "123456");
const BAD = () => hashExamPin("user-1", "ep-1", "000000");

function state(over: Partial<PinAttemptState> = {}): PinAttemptState {
  return {
    examPinHash: GOOD(),
    examPinExpiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    examPinAttempts: 0,
    examPinLockedUntil: null,
    ...over,
  };
}

describe("exam-pin — hash & generate", () => {
  it("generateRandomExamPin menghasilkan 6 digit angka", () => {
    for (let i = 0; i < 50; i++) {
      expect(generateRandomExamPin()).toMatch(/^\d{6}$/);
    }
  });

  it("hash terikat user+periode: PIN sama di user lain menghasilkan hash berbeda", () => {
    expect(hashExamPin("user-1", "ep-1", "123456")).toBe(hashExamPin("user-1", "ep-1", "123456"));
    expect(hashExamPin("user-1", "ep-1", "123456")).not.toBe(hashExamPin("user-2", "ep-1", "123456"));
    expect(hashExamPin("user-1", "ep-1", "123456")).not.toBe(hashExamPin("user-1", "ep-1", "654321"));
    expect(hashExamPin("user-1", "ep-1", "123456")).not.toContain("123456");
  });

  it("PIN_PEPPER mengubah hash (pepper terpisah dari JWT_SECRET)", () => {
    const derived = GOOD();
    process.env.PIN_PEPPER = "pepper-lain-0123456789abcdef";
    expect(GOOD()).not.toBe(derived);
    delete process.env.PIN_PEPPER;
  });
});

describe("exam-pin — evaluatePinAttempt", () => {
  it("PIN benar diterima dan percobaan direset", () => {
    const { outcome, next } = evaluatePinAttempt(state({ examPinAttempts: 2 }), GOOD(), now);
    expect(outcome.ok).toBe(true);
    expect(next.examPinAttempts).toBe(0);
    expect(next.examPinLockedUntil).toBeNull();
  });

  it("PIN salah menambah percobaan tanpa mengunci sebelum batas", () => {
    const { outcome, next } = evaluatePinAttempt(state(), BAD(), now);
    expect(outcome).toEqual({ ok: false, reason: "WRONG_PIN" });
    expect(next.examPinAttempts).toBe(1);
    expect(next.examPinLockedUntil).toBeNull();
  });

  it(`percobaan ke-${EXAM_PIN_MAX_ATTEMPTS} yang salah mengunci 15 menit`, () => {
    const { outcome, next } = evaluatePinAttempt(
      state({ examPinAttempts: EXAM_PIN_MAX_ATTEMPTS - 1 }),
      BAD(),
      now
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe("LOCKED");
    expect(next.examPinLockedUntil?.getTime()).toBe(now.getTime() + EXAM_PIN_LOCK_MS);
  });

  it("selama terkunci, PIN benar pun ditolak", () => {
    const { outcome } = evaluatePinAttempt(
      state({ examPinLockedUntil: new Date(now.getTime() + 5 * 60 * 1000) }),
      GOOD(),
      now
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe("LOCKED");
  });

  it("setelah kunci lewat, PIN benar diterima lagi", () => {
    const { outcome, next } = evaluatePinAttempt(
      state({ examPinLockedUntil: new Date(now.getTime() - 1000) }),
      GOOD(),
      now
    );
    expect(outcome.ok).toBe(true);
    expect(next.examPinAttempts).toBe(0);
  });

  it("PIN kedaluwarsa ditolak", () => {
    const { outcome } = evaluatePinAttempt(
      state({ examPinExpiresAt: new Date(now.getTime() - 1000) }),
      GOOD(),
      now
    );
    expect(outcome).toEqual({ ok: false, reason: "EXPIRED" });
  });

  it("PIN belum diterbitkan ditolak", () => {
    const { outcome } = evaluatePinAttempt(state({ examPinHash: null }), GOOD(), now);
    expect(outcome).toEqual({ ok: false, reason: "NOT_ISSUED" });
  });
});
