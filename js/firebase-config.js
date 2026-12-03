/**
 * SI-KARCIS — Konfigurasi Firebase v10 (Authentication & Cloud Firestore)
 * Seluruh kunci konfigurasi dimuat secara dinamis dari js/env.generated.js
 * (dibuat saat build dari .env lokal atau Netlify Environment Variables).
 * Tidak ada kunci API, token, atau kata sandi admin yang ditulis langsung di kode sumber.
 */

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore, initializeFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

try {
  await import("./env.generated.js");
} catch {
  // Jika env.generated.js belum dibuat (belum menjalankan build/env generator), gunakan fallback lokal aman.
}

const runtimeEnv = (typeof globalThis !== "undefined" && globalThis.__SIKARCIS_ENV__) || {};
const envFirebase = runtimeEnv.firebase || {};

const firebaseConfig = {
  apiKey: String(envFirebase.apiKey || "").trim(),
  authDomain: String(envFirebase.authDomain || "").trim(),
  projectId: String(envFirebase.projectId || "").trim(),
  storageBucket: String(envFirebase.storageBucket || "").trim(),
  messagingSenderId: String(envFirebase.messagingSenderId || "").trim(),
  appId: String(envFirebase.appId || "").trim()
};

export const IS_PRODUCTION =
  String(runtimeEnv.appEnv || "").toLowerCase() === "production" ||
  (typeof location !== "undefined" &&
    location.hostname !== "localhost" &&
    location.hostname !== "127.0.0.1" &&
    location.hostname !== "[::1]" &&
    location.protocol !== "file:");

export const ADMIN_EMAIL_WHITELIST = Array.isArray(runtimeEnv.adminEmails)
  ? runtimeEnv.adminEmails.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)
  : [];

export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
      !firebaseConfig.apiKey.startsWith("YOUR_") &&
      !firebaseConfig.apiKey.startsWith("your_") &&
      firebaseConfig.projectId &&
      !firebaseConfig.projectId.startsWith("YOUR_") &&
      !firebaseConfig.projectId.startsWith("your_") &&
      firebaseConfig.appId &&
      !firebaseConfig.appId.startsWith("YOUR_") &&
      !firebaseConfig.appId.startsWith("your_")
  );
}

export function isAdminEmail(email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return false;
  return ADMIN_EMAIL_WHITELIST.includes(clean);
}

let app = null;
let auth = null;
let db = null;

if (isFirebaseConfigured()) {
  const existingPrimary = getApps().find((a) => a.name === "[DEFAULT]");
  app = existingPrimary || initializeApp(firebaseConfig);
  auth = getAuth(app);
  try {
    db = initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true,
      useFetchStreams: false
    });
  } catch {
    db = getFirestore(app);
  }
}

/**
 * Mengembalikan instance Auth sekunder terisolasi agar Admin dapat mendaftarkan akun Petugas
 * di Firebase Authentication tanpa mengganti sesi login Admin yang sedang aktif.
 */
export function getSecondaryAuth() {
  if (!isFirebaseConfigured()) return null;
  const helperName = "sikarcis-admin-provisioner";
  const existing = getApps().find((a) => a.name === helperName);
  const secondaryApp = existing || initializeApp(firebaseConfig, helperName);
  return getAuth(secondaryApp);
}

export { app, auth, db, firebaseConfig };
