// Token repair skema satu kali — insiden P2022 (18 Des 2026).
//
// User memerintahkan agen menjalankan curl repair sendiri tanpa
// admin key user. Token mentah dibuat agen di shell sesi repair
// dan tidak pernah masuk repo/chat/log — yang tertanam di sini
// hanya SHA-256-nya. Modul ini sengaja terpisah dari
// schema-repair.ts (yang mengimpor Prisma) agar aman diimpor
// middleware Edge; validator memakai Web Crypto (crypto.subtle)
// yang tersedia di Edge maupun Node.
//
// Token mati bersama endpoint-nya: commit cleanup menghapus
// modul ini, route schema-repair, dan jalur token di middleware.

/** SHA-256 token repair satu kali (hex). */
export const REPAIR_TOKEN_SHA256 =
  "2298359e012eba0226ae6e93090ac8eb6a83c522e57435fe5f4cab47d5d5e4c4";

/** True bila token cocok dengan hash tertanam (banding konstan-waktu). */
export async function isRepairTokenValid(
  token: string | null | undefined
): Promise<boolean> {
  if (!token) return false;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );
  const actual = new Uint8Array(digest);
  const expected = new Uint8Array(REPAIR_TOKEN_SHA256.length / 2);
  for (let i = 0; i < expected.length; i++) {
    expected[i] = parseInt(REPAIR_TOKEN_SHA256.slice(i * 2, i * 2 + 2), 16);
  }
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) {
    diff |= actual[i] ^ expected[i];
  }
  return diff === 0;
}
