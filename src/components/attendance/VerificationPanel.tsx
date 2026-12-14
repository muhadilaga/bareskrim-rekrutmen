"use client";

import React, { useCallback, useEffect, useState } from "react";

/**
 * Panel verifikasi kepemilikan + PIN ujian (Fase 1).
 * - Belum terverifikasi: tombol Roblox OAuth + alur kode bio.
 * - Terverifikasi & roleEligible: tombol terbitkan PIN (ditampilkan sekali).
 */
export function VerificationPanel({
  username,
  ownershipStatus,
  roleEligible,
  roleStatus,
  roleError,
  onVerified,
}: {
  username: string;
  ownershipStatus?: string | null;
  roleEligible?: boolean;
  roleStatus?: string | null;
  roleError?: string | null;
  onVerified?: () => void;
}) {
  const [verified, setVerified] = useState(ownershipStatus === "VERIFIED");
  const [bioCode, setBioCode] = useState<string | null>(null);
  const [bioExpiresAt, setBioExpiresAt] = useState<string | null>(null);
  const [bioBusy, setBioBusy] = useState(false);
  const [pin, setPin] = useState<string | null>(null);
  const [pinIssued, setPinIssued] = useState<boolean | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [roleBusy, setRoleBusy] = useState(false);
  const [currentRoleStatus, setCurrentRoleStatus] = useState<string | null>(roleStatus ?? null);
  const [currentRoleError, setCurrentRoleError] = useState<string | null>(roleError ?? null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    setVerified(ownershipStatus === "VERIFIED");
  }, [ownershipStatus]);

  useEffect(() => {
    setCurrentRoleStatus(roleStatus ?? null);
    setCurrentRoleError(roleError ?? null);
  }, [roleStatus, roleError]);

  const refreshPinStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/exam/pin");
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.ok) {
        setPinIssued(!!json.pinIssued);
      }
    } catch {
      // abaikan; status PIN bukan kritis untuk render
    }
  }, []);

  useEffect(() => {
    if (verified && roleEligible) {
      void refreshPinStatus();
    }
  }, [verified, roleEligible, refreshPinStatus]);

  async function requestBioCode() {
    setBioBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/verify/bio-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ robloxUsername: username }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.ok) {
        setBioCode(json.code);
        setBioExpiresAt(json.expiresAt);
        setMessage({ ok: true, text: json.message });
      } else {
        setMessage({ ok: false, text: json.message || "Gagal menerbitkan kode verifikasi." });
      }
    } catch {
      setMessage({ ok: false, text: "Terjadi kesalahan jaringan. Silakan coba lagi." });
    } finally {
      setBioBusy(false);
    }
  }

  async function checkBioCode() {
    setBioBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/verify/bio-code/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ robloxUsername: username }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.ok) {
        setVerified(true);
        setBioCode(null);
        setMessage({ ok: true, text: json.message });
        onVerified?.();
      } else {
        setMessage({ ok: false, text: json.message || "Kode belum terverifikasi." });
      }
    } catch {
      setMessage({ ok: false, text: "Terjadi kesalahan jaringan. Silakan coba lagi." });
    } finally {
      setBioBusy(false);
    }
  }

  async function retryRole() {
    setRoleBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/attendance/role/retry", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.ok) {
        setCurrentRoleStatus(json.roleStatus ?? (json.roleAssigned ? "assigned" : "failed"));
        setCurrentRoleError(json.roleError ?? null);
        setMessage({ ok: !!json.roleAssigned, text: json.message });
        if (json.roleAssigned) onVerified?.();
      } else {
        setMessage({ ok: false, text: json.message || "Gagal memproses pemberian role." });
      }
    } catch {
      setMessage({ ok: false, text: "Terjadi kesalahan jaringan. Silakan coba lagi." });
    } finally {
      setRoleBusy(false);
    }
  }

  async function issuePin() {
    setPinBusy(true);
    setMessage(null);
    try {
      const res = await fetch("/api/exam/pin", { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.ok) {
        setPin(json.examPin);
        setPinIssued(true);
        setMessage({ ok: true, text: json.message });
      } else {
        setMessage({ ok: false, text: json.message || "Gagal menerbitkan PIN ujian." });
      }
    } catch {
      setMessage({ ok: false, text: "Terjadi kesalahan jaringan. Silakan coba lagi." });
    } finally {
      setPinBusy(false);
    }
  }

  const boxStyle: React.CSSProperties = {
    background: "rgba(181, 34, 40, 0.12)",
    border: "1px solid rgba(181, 34, 40, 0.45)",
    borderRadius: "6px",
    padding: "14px",
    marginTop: "12px",
  };

  return (
    <div style={boxStyle}>
      <span
        style={{
          fontSize: "10px",
          letterSpacing: "0.12em",
          color: "var(--casis-gold)",
          display: "block",
          textTransform: "uppercase",
          fontWeight: 700,
        }}
      >
        {verified ? "PIN UJIAN (TAHAP AKADEMIK)" : "VERIFIKASI KEPEMILIKAN AKUN ROBLOX"}
      </span>

      {message && (
        <p
          style={{
            margin: "8px 0 0",
            fontSize: "12px",
            color: message.ok ? "var(--casis-green, #78c889)" : "#e08a8a",
          }}
        >
          {message.text}
        </p>
      )}

      {!verified && (
        <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "10px" }}>
          <p style={{ margin: 0, fontSize: "12px", color: "var(--casis-muted)" }}>
            Absensi Anda sudah tercatat. Buktikan akun Roblox ini milik Anda untuk menerima PIN
            ujian dan role Tahap Akademik.
          </p>
          <div className="flex flex-wrap gap-2">
            <a
              href="/api/auth/roblox/start"
              className="attendance-submit-btn"
              style={{ marginTop: 0, textDecoration: "none", minHeight: "40px", fontSize: "11px", padding: "8px 14px" }}
            >
              Verifikasi dengan Roblox →
            </a>
            <button
              type="button"
              onClick={requestBioCode}
              disabled={bioBusy}
              className="attendance-secondary-btn"
              style={{ minHeight: "40px", fontSize: "11px", padding: "8px 14px" }}
            >
              {bioBusy ? "Memproses..." : "Gunakan Kode Bio"}
            </button>
          </div>
          {bioCode && (
            <div>
              <p style={{ margin: "0 0 6px", fontSize: "12px", color: "var(--casis-muted)" }}>
                Tempel kode ini di deskripsi (bio) profil Roblox Anda, simpan, lalu tekan Periksa.
                {bioExpiresAt
                  ? ` Berlaku sampai ${new Date(bioExpiresAt).toLocaleTimeString("id-ID")} WIB.`
                  : ""}
              </p>
              <strong
                style={{
                  fontSize: "22px",
                  letterSpacing: "0.2em",
                  color: "#ffffff",
                  display: "block",
                  margin: "4px 0",
                  fontFamily: "monospace",
                  textAlign: "center",
                }}
              >
                {bioCode}
              </strong>
              <button
                type="button"
                onClick={checkBioCode}
                disabled={bioBusy}
                className="attendance-submit-btn"
                style={{ minHeight: "40px", fontSize: "11px", padding: "8px 14px" }}
              >
                {bioBusy ? "Memeriksa..." : "Periksa Bio Saya"}
              </button>
            </div>
          )}
        </div>
      )}

      {verified && roleEligible && (
        <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
          {currentRoleStatus === "assigned" ? (
            <p style={{ margin: 0, fontSize: "12px", color: "var(--casis-green, #78c889)" }}>
              Role Tahap Akademik terpasang di Discord Anda.
            </p>
          ) : (
            <>
              <p style={{ margin: 0, fontSize: "12px", color: "#e08a8a" }}>
                Role Tahap Akademik belum terpasang
                {currentRoleError ? `: ${currentRoleError}` : "."} Pastikan Anda sudah
                bergabung ke server Discord Pusdik dengan username yang sama seperti saat
                absen, lalu coba lagi.
              </p>
              <button
                type="button"
                onClick={retryRole}
                disabled={roleBusy}
                className="attendance-secondary-btn"
                style={{ minHeight: "40px", fontSize: "11px", padding: "8px 14px" }}
              >
                {roleBusy ? "Memproses..." : "Coba Berikan Role Lagi"}
              </button>
            </>
          )}
        </div>
      )}

      {verified && roleEligible && (
        <div style={{ marginTop: "10px" }}>
          {pin ? (
            <div style={{ textAlign: "center" }}>
              <strong
                style={{
                  fontSize: "24px",
                  letterSpacing: "0.25em",
                  color: "#ffffff",
                  display: "block",
                  margin: "4px 0",
                  fontFamily: "monospace",
                }}
              >
                {pin}
              </strong>
              <span style={{ fontSize: "11px", color: "var(--casis-muted)" }}>
                Simpan PIN 6 digit ini untuk verifikasi masuk ke ruang Ujian. PIN hanya
                ditampilkan sekali.
              </span>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <p style={{ margin: 0, fontSize: "12px", color: "var(--casis-muted)" }}>
                {pinIssued
                  ? "PIN Anda sudah diterbitkan. Bila lupa, terbitkan PIN baru — PIN lama tidak berlaku lagi."
                  : "Kepemilikan terverifikasi. Terbitkan PIN ujian Anda."}
              </p>
              <button
                type="button"
                onClick={issuePin}
                disabled={pinBusy}
                className="attendance-submit-btn"
                style={{ minHeight: "40px", fontSize: "11px", padding: "8px 14px" }}
              >
                {pinBusy ? "Menerbitkan..." : pinIssued ? "Terbitkan PIN Baru" : "Ambil PIN Ujian"}
              </button>
            </div>
          )}
        </div>
      )}

      {verified && !roleEligible && (
        <p style={{ margin: "8px 0 0", fontSize: "12px", color: "var(--casis-muted)" }}>
          Kepemilikan terverifikasi. PIN ujian tersedia setelah motivasi Anda disetujui
          instruktur (Tahap Akademik).
        </p>
      )}
    </div>
  );
}
