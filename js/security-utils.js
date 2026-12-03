/**
 * Utilitas Keamanan Frontend SI-KARCIS (js/security-utils.js)
 * - Sanitasi input & pencegahan XSS (Cross-Site Scripting)
 * - Validasi kekuatan kata sandi & hashing PBKDF2 untuk mode fallback lokal
 * - Sanitasi pesan error & pembungkaman log debug sensitif di lingkungan production
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function sanitizePlainText(input, { maxLen = 200, allowNewlines = false } = {}) {
  let s = String(input ?? '');
  // Hapus karakter kontrol berbahaya selain tab/newline opsional
  s = allowNewlines
    ? s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    : s.replace(/[\u0000-\u001F\u007F]/g, ' ');
  // Hapus tag/angle brackets serta skema javascript:/data: yang berpotensi XSS
  s = s
    .replace(/[<>]/g, '')
    .replace(/(javascript|vbscript|data)\s*:/gi, '');
  if (!allowNewlines) {
    s = s.replace(/\s+/g, ' ');
  } else {
    s = s.replace(/[ \t]+/g, ' ');
  }
  return s.trim().slice(0, maxLen);
}

export function sanitizeEmailInput(input, maxLen = 120) {
  return sanitizePlainText(input, { maxLen })
    .toLowerCase()
    .replace(/\s+/g, '');
}

export function sanitizeKodeSeriInput(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 12);
}

export function sanitizePositiveInt(val, { min = 1, max = 1000000 } = {}) {
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export function sanitizeNonNegativeNumber(val, { min = 0, max = 10000000000 } = {}) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export function validatePasswordStrength(password) {
  const pw = String(password ?? '');
  if (pw.length < 8) {
    return { valid: false, message: 'Kata sandi minimal 8 karakter.' };
  }
  if (pw.length > 128) {
    return { valid: false, message: 'Kata sandi maksimal 128 karakter.' };
  }
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) {
    return { valid: false, message: 'Kata sandi harus mengandung kombinasi huruf dan angka.' };
  }
  return { valid: true, message: '' };
}

export function sanitizeUserRecord(userObj) {
  if (!userObj || typeof userObj !== 'object') return null;
  const clean = { ...userObj };
  delete clean.password;
  delete clean.passwordHash;
  delete clean.passwordSalt;
  delete clean.idToken;
  delete clean.accessToken;
  delete clean.refreshToken;
  return clean;
}

export function toSessionSummary(userObj) {
  if (!userObj || typeof userObj !== 'object') return null;
  return {
    uid: String(userObj.uid || userObj.id || ''),
    nama: sanitizePlainText(userObj.nama || '', { maxLen: 100 }),
    unitTugas: sanitizePlainText(userObj.unitTugas || '', { maxLen: 120 }),
    email: sanitizeEmailInput(userObj.email || ''),
    role: userObj.role === 'admin' ? 'admin' : 'user',
    status: userObj.status === 'approved' ? 'approved' : userObj.status === 'rejected' ? 'rejected' : 'pending',
    allowedFacilityIds: Array.isArray(userObj.allowedFacilityIds) ? userObj.allowedFacilityIds : [],
    allowedFacilityNames: Array.isArray(userObj.allowedFacilityNames) ? userObj.allowedFacilityNames : []
  };
}

export function generateSaltHex(byteLen = 16) {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteLen);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

export async function hashPasswordLocal(password, saltHex) {
  const pw = String(password ?? '');
  const salt = String(saltHex || generateSaltHex(16));
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      enc.encode(pw),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const derived = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(`sikarcis:${salt}`),
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );
    const hashHex = Array.from(new Uint8Array(derived), (b) => b.toString(16).padStart(2, '0')).join('');
    return { salt, hash: hashHex };
  }
  throw new Error('Web Crypto API tidak tersedia di browser ini.');
}

export async function verifyPasswordLocal(password, userRecord) {
  if (!userRecord || !password) return false;
  if (userRecord.passwordHash && userRecord.passwordSalt) {
    try {
      const { hash } = await hashPasswordLocal(password, userRecord.passwordSalt);
      if (hash.length !== userRecord.passwordHash.length) return false;
      let diff = 0;
      for (let i = 0; i < hash.length; i++) {
        diff |= hash.charCodeAt(i) ^ userRecord.passwordHash.charCodeAt(i);
      }
      return diff === 0;
    } catch {
      return false;
    }
  }
  return false;
}

export function isProductionRuntime() {
  try {
    const envObj = (typeof globalThis !== 'undefined' && globalThis.__SIKARCIS_ENV__) || {};
    if (String(envObj.appEnv || '').toLowerCase() === 'production') return true;
    if (typeof location !== 'undefined') {
      const host = String(location.hostname || '').toLowerCase();
      if (
        host &&
        host !== 'localhost' &&
        host !== '127.0.0.1' &&
        host !== '[::1]' &&
        location.protocol !== 'file:'
      ) {
        return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

export function safeDebugWarn(context, err = null) {
  if (isProductionRuntime()) return;
  const code = err && typeof err === 'object' && err.code ? String(err.code) : 'notice';
  console.warn(`[SI-KARCIS] ${sanitizePlainText(context, { maxLen: 120 })} (${code})`);
}

export function getSafeErrorMessage(err, fallback = 'Terjadi kesalahan saat memproses permintaan. Silakan coba kembali.') {
  if (!err) return fallback;
  const code = String(err?.code || '').toLowerCase();
  const safeAppCodes = {
    'auth/invalid-credential': 'Nama lengkap / email atau kata sandi tidak sesuai.',
    'auth/wrong-password': 'Nama lengkap / email atau kata sandi tidak sesuai.',
    'auth/user-not-found': 'Nama lengkap / email atau kata sandi tidak sesuai.',
    'auth/invalid-email': 'Format email atau identitas masuk tidak valid.',
    'auth/email-already-in-use': 'Akun dengan nama/email tersebut sudah terdaftar.',
    'auth/weak-password': 'Kata sandi terlalu lemah. Gunakan minimal 8 karakter dengan huruf dan angka.',
    'auth/too-many-requests': 'Terlalu banyak percobaan masuk. Tunggu beberapa saat lalu coba lagi.',
    'auth/network-request-failed': 'Koneksi jaringan terganggu. Periksa sambungan internet Anda.',
    'permission-denied': 'Anda tidak memiliki izin untuk melakukan operasi ini.',
    unavailable: 'Layanan server sedang sibuk atau offline. Silakan coba sebentar lagi.'
  };
  if (code && safeAppCodes[code]) {
    return safeAppCodes[code];
  }
  if (err?.isSafeUserMessage && typeof err.message === 'string' && err.message.trim()) {
    return sanitizePlainText(err.message, { maxLen: 220 });
  }
  return fallback;
}

export function createSafeUserError(message, code = '') {
  const e = new Error(message);
  e.isSafeUserMessage = true;
  if (code) e.code = code;
  return e;
}
