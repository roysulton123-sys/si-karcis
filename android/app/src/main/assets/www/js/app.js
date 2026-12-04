/**
 * ============================================================================
 * SI-KARCIS — Sistem Manajemen Inventaris, Distribusi Seri & Retribusi Karcis
 * ============================================================================
 * Modul Utama Aplikasi (js/app.js)
 * Fitur Utama:
 * 1. Otentikasi & Role-Based Access Control (Admin vs User/Petugas)
 *    - Mendukung Firebase v10 (Auth + Cloud Firestore) & Local Fallback Mode
 * 2. Manajemen & Persetujuan Pendaftaran Akun User (Pending -> Approved / Rejected)
 * 3. Portal Khusus User/Petugas:
 *    - Pengajuan Permintaan Karcis Baru
 *    - Pengembalian Sisa Karcis Sesuai Nomor Seri yang Diterima & Digunakan
 *    - Proteksi Penuh (User tidak dapat mengubah komponen/master sistem)
 * 4. Persetujuan / Penolakan Permintaan Karcis oleh Admin (Alokasi Seri 5-Digit)
 * 5. Anti-Bentrok Seri saat Retur (Rollback Batch Induk atau Buat Batch Retur Baru)
 * 6. Cetak Rekapitulasi Pemasukan & Pengeluaran Karcis (Print/PDF & Export Excel)
 * ============================================================================
 */

import {
  auth,
  db,
  firebaseConfig,
  isFirebaseConfigured,
  isAdminEmail,
  getSecondaryAuth
} from './firebase-config.js';

import {
  escapeHtml,
  sanitizePlainText,
  sanitizeEmailInput,
  sanitizeKodeSeriInput,
  sanitizePositiveInt,
  sanitizeNonNegativeNumber,
  validatePasswordStrength,
  sanitizeUserRecord,
  toSessionSummary,
  generateSaltHex,
  hashPasswordLocal,
  safeDebugWarn,
  getSafeErrorMessage,
  createSafeUserError
} from './security-utils.js';

import {
  onAuthStateChanged,
  createUserWithEmailAndPassword,
  signOut
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';

import {
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  deleteField,
  onSnapshot,
  query,
  where,
  limit,
  writeBatch,
  runTransaction,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

export { escapeHtml };

/* ==========================================================================
   1. KONSTANTA KOLEKSI & LOCAL STORAGE KEYS
   ========================================================================== */
const COL_FACILITIES = 'karcis_facilities';
const COL_STOCK = 'karcis_stock';
const COL_DISTRIBUSI = 'karcis_distribusi';
const COL_LOGS = 'karcis_logs';
const COL_USERS = 'karcis_users';
const COL_REQUESTS = 'karcis_requests';
const COL_SETTINGS = 'karcis_settings';

const LS_SIGNATORIES_KEY = 'sikarcis_signatories_v1';
const LS_TAHUN_KEY = 'sikarcis_selected_tahun_v1';

// Keys Local Fallback Mode (sinkron dengan index.html)
const LS_USERS_KEY = 'sikarcis_local_users_v1';
const LS_SESSION_KEY = 'sikarcis_local_session_v1';
const LS_LOGS_KEY = 'sikarcis_local_logs_v1';
const LS_FACILITIES_KEY = 'sikarcis_local_facilities_v1';
const LS_STOCK_KEY = 'sikarcis_local_stock_v1';
const LS_DISTRIBUSI_KEY = 'sikarcis_local_distribusi_v1';
const LS_REQUESTS_KEY = 'sikarcis_local_requests_v1';
const LS_FACILITIES_SEEDED_KEY = 'sikarcis_facilities_seeded_v1';

const STOCK_LOW_THRESHOLD_LEMBAR = 200; // Peringatan stok menipis: di bawah 2 bendel (< 200 lembar)

/**
 * 7 Data Awal Master Jenis Fasilitas (Auto-Seeding)
 */
const INITIAL_FACILITIES_SEED = [
  { namaFasilitas: 'Pedagang Kaki Lima (PKL)', tarifSatuan: 2000, kodeDefault: 'PKL', batasMinimum: 300, isActive: true },
  { namaFasilitas: 'Mainan', tarifSatuan: 3000, kodeDefault: 'MNN', batasMinimum: 200, isActive: true },
  { namaFasilitas: 'Kolam Renang Anak', tarifSatuan: 5000, kodeDefault: 'KRA', batasMinimum: 200, isActive: true },
  { namaFasilitas: 'Kolam Dewasa', tarifSatuan: 10000, kodeDefault: 'KRD', batasMinimum: 200, isActive: true },
  { namaFasilitas: 'Kolam Renang Indoor', tarifSatuan: 15000, kodeDefault: 'KRI', batasMinimum: 150, isActive: true },
  { namaFasilitas: 'Kolam Renang Outdoor', tarifSatuan: 12000, kodeDefault: 'KRO', batasMinimum: 150, isActive: true },
  { namaFasilitas: 'Toilet', tarifSatuan: 2000, kodeDefault: 'TLT', batasMinimum: 400, isActive: true }
];

/* ==========================================================================
   2. STATE GLOBAL APLIKASI
   ========================================================================== */
const state = {
  mode: isFirebaseConfigured() ? 'cloud' : 'local',
  currentUser: null, // { uid, nama, nip, unitTugas, noHp, email, role: 'admin'|'user', status: 'approved' }
  tahun: localStorage.getItem(LS_TAHUN_KEY) || '2026',
  activeView: 'dashboard',
  compositionChartMode: 'doughnut',

  // Data Collections
  facilities: [],
  stocks: [],
  distributions: [],
  logs: [],
  users: [],
  requests: [],

  // Loading Flags
  loaded: {
    facilities: false,
    stocks: false,
    distributions: false,
    logs: false,
    users: false,
    requests: false
  },

  // Unsubscribe functions for Firestore listeners
  unsubscribers: {
    facilities: null,
    stocks: null,
    distributions: null,
    logs: null,
    users: null,
    requests: null,
    settings: null
  },

  // Selection state untuk hapus riwayat aktivitas via checkbox
  selectedLogIds: new Set(),

  // Filter & Pagination States
  filters: {
    notifTab: 'ALL',
    dist: {
      search: '',
      facilityId: 'ALL',
      status: 'ALL',
      periodMode: 'MONTH',
      month: String(new Date().getMonth() + 1).padStart(2, '0'),
      page: 1,
      perPage: 10
    },
    stok: { search: '', facilityId: 'ALL', status: 'ALL', page: 1, perPage: 10 },
    fac: { search: '' },
    users: { search: '', status: 'ALL' },
    rep: { type: 'ALL', startDate: '', endDate: '', facilityId: 'ALL', status: 'ALL' },
    logsSearch: '',
    logsPeriodMode: 'YEAR',
    logsMonth: 'ALL'
  },

  // Chart.js Instances
  charts: {
    monthlyTrend: null,
    facilityComposition: null
  },

  // Sinkronisasi otomatis lintas perangkat & tab tanpa reload
  sync: {
    timer: null,
    retryTimer: null,
    inFlight: false,
    mutationSeq: 0,
    fingerprints: {},
    channel: null,
    hooksBound: false
  },

  seedingInProgress: false,
  cloudSeedChecked: false,
  facilitiesSeededKnown: false,
  cloudMetaMarked: false
};

/* ==========================================================================
   3. FUNGSI UTILITAS FORMATTER & KALKULASI SERI 5-DIGIT
   ========================================================================== */

export function padSeri(num) {
  const n = Math.max(0, Math.floor(Number(num) || 0));
  return String(n).padStart(5, '0');
}

export function formatSingleSeri(kodeHuruf, num) {
  const code = String(kodeHuruf || '').trim().toUpperCase();
  return `${code} ${padSeri(num)}`.trim();
}

export function formatSeriRange(kodeHuruf, startNum, endNum) {
  const code = String(kodeHuruf || '').trim().toUpperCase();
  return `${code} ${padSeri(startNum)} - ${code} ${padSeri(endNum)}`.trim();
}

export function parseSeriRange(seriStr) {
  if (!seriStr || typeof seriStr !== 'string') return null;
  const cleaned = seriStr.trim();
  const match = cleaned.match(/^([A-Za-z0-9_-]+)\s+(\d+)\s*-\s*(?:[A-Za-z0-9_-]+\s+)?(\d+)$/);
  if (!match) return null;
  return {
    kodeHuruf: match[1].toUpperCase(),
    start: parseInt(match[2], 10),
    end: parseInt(match[3], 10)
  };
}

export function formatRupiah(amount) {
  const n = Math.round(Number(amount) || 0);
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(n);
}

export function formatNumber(num) {
  return new Intl.NumberFormat('id-ID').format(Math.round(Number(num) || 0));
}

export function toBendelLembar(totalLembar) {
  const total = Math.max(0, Math.floor(Number(totalLembar) || 0));
  const bendel = Math.floor(total / 100);
  const lembar = total % 100;
  return {
    total,
    bendel,
    lembar,
    formatted: `${formatNumber(bendel)} Bendel + ${formatNumber(lembar)} Lembar`,
    shortFormatted: `${formatNumber(bendel)} Bdl ${formatNumber(lembar)} Lbr`
  };
}

export function getTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatDateIndo(dateStr) {
  if (!dateStr) return '—';
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  const months = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];
  const y = parts[0];
  const mIdx = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  return `${d} ${months[mIdx] || parts[1]} ${y}`;
}

export function formatBendelLembarDinas(totalLembar) {
  const t = Math.max(0, Math.floor(Number(totalLembar) || 0));
  const bdl = Math.floor(t / 100);
  const lbr = t % 100;
  return `${formatNumber(bdl)} Bendel ${formatNumber(lbr)} Lembar`;
}

export function formatDateShort(dateStr) {
  if (!dateStr) return '—';
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const y = parts[0];
  const mIdx = parseInt(parts[1], 10) - 1;
  const d = parts[2];
  return `${d} ${months[mIdx] || parts[1]} ${y}`;
}

export function formatTimestamp(ts) {
  if (!ts) return 'Baru saja';
  try {
    const date = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
    if (isNaN(date.getTime())) return 'Baru saja';
    return new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(date);
  } catch {
    return 'Baru saja';
  }
}

export function getTimestampMillis(ts) {
  if (!ts) return Date.now();
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return isNaN(parsed) ? 0 : parsed;
  }
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  return 0;
}

const MONTH_NAMES_ID = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember'
];

export function getMonthNameId(monthStr) {
  const idx = parseInt(String(monthStr || '1'), 10) - 1;
  return MONTH_NAMES_ID[idx] || String(monthStr || '');
}

export function getTimestampDateObj(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === 'function') {
    const d = ts.toDate();
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof ts.seconds === 'number') {
    return new Date(ts.seconds * 1000);
  }
  const d = new Date(ts);
  return isNaN(d.getTime()) ? null : d;
}

export function getStockDateISO(stockObj) {
  if (!stockObj) return '';
  if (stockObj.tanggalMasuk && /^\d{4}-\d{2}-\d{2}$/.test(String(stockObj.tanggalMasuk))) {
    return String(stockObj.tanggalMasuk);
  }
  if (stockObj.tanggal && /^\d{4}-\d{2}-\d{2}$/.test(String(stockObj.tanggal))) {
    return String(stockObj.tanggal);
  }
  const dt = getTimestampDateObj(stockObj.createdAt);
  if (dt) {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return `${stockObj.tahun || state.tahun}-01-01`;
}

export function getLogMonth2Digit(logObj) {
  const dt = getTimestampDateObj(logObj?.waktu);
  if (dt) {
    return String(dt.getMonth() + 1).padStart(2, '0');
  }
  return String(new Date().getMonth() + 1).padStart(2, '0');
}

export function isSetoranPengajuan(reqObj) {
  return String(reqObj?.jenisPengajuan || '').toUpperCase() === 'SETORAN';
}

export function isReturPengajuan(reqObj) {
  const jenis = String(reqObj?.jenisPengajuan || '').toUpperCase();
  return jenis === 'RETUR' || jenis === 'SETORAN';
}

/* ==========================================================================
   4. KOMPONEN UX MODERN: TOAST NOTIFICATION & CUSTOM CONFIRM MODAL
   ========================================================================== */

export function showToast(type = 'info', title = '', message = '', duration = 4200) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const styles = {
    success: {
      border: 'border-emerald-500/40',
      bg: 'bg-slate-900/95',
      iconBg: 'bg-emerald-500/20 text-emerald-400',
      icon: `<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" /></svg>`
    },
    error: {
      border: 'border-rose-500/50',
      bg: 'bg-slate-900/95',
      iconBg: 'bg-rose-500/20 text-rose-400',
      icon: `<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>`
    },
    warning: {
      border: 'border-amber-500/50',
      bg: 'bg-slate-900/95',
      iconBg: 'bg-amber-500/20 text-amber-400',
      icon: `<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>`
    },
    info: {
      border: 'border-blue-500/40',
      bg: 'bg-slate-900/95',
      iconBg: 'bg-blue-500/20 text-blue-400',
      icon: `<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>`
    }
  };

  const st = styles[type] || styles.info;
  const toast = document.createElement('div');
  toast.className = `pointer-events-auto flex items-start gap-3 p-4 rounded-2xl border ${st.border} ${st.bg} text-white shadow-2xl backdrop-blur-md toast-enter`;
  toast.innerHTML = `
    <div class="w-9 h-9 rounded-xl ${st.iconBg} flex items-center justify-center shrink-0 mt-0.5">
      ${st.icon}
    </div>
    <div class="flex-1 min-w-0">
      <p class="text-xs sm:text-sm font-bold text-white leading-snug">${escapeHtml(title)}</p>
      ${message ? `<p class="text-xs text-slate-300 mt-0.5 leading-relaxed">${escapeHtml(message)}</p>` : ''}
    </div>
    <button type="button" aria-label="Tutup notifikasi" class="text-slate-400 hover:text-white p-1 rounded-lg transition">
      <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
      </svg>
    </button>
  `;

  const closeBtn = toast.querySelector('button');
  const removeToast = () => {
    toast.classList.remove('toast-enter');
    toast.classList.add('toast-exit');
    setTimeout(() => toast.remove(), 200);
  };
  closeBtn.addEventListener('click', removeToast);
  container.appendChild(toast);
  setTimeout(removeToast, duration);
}

/**
 * Custom Confirmation Modal (Menggantikan dialog konfirmasi bawaan browser)
 */
let confirmResolveFn = null;

export function showConfirmModal({
  title = 'Konfirmasi Tindakan',
  message = 'Apakah Anda yakin ingin melanjutkan tindakan ini?',
  confirmText = 'Ya, Lanjutkan',
  cancelText = 'Batal',
  variant = 'primary'
} = {}) {
  const modal = document.getElementById('modal-confirm');
  const titleEl = document.getElementById('confirm-modal-title');
  const msgEl = document.getElementById('confirm-modal-message');
  const okBtn = document.getElementById('btn-confirm-ok');
  const cancelBtn = document.getElementById('btn-confirm-cancel');
  const iconBox = document.getElementById('confirm-modal-icon');

  if (!modal || !titleEl || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(false);
  }

  titleEl.textContent = title;
  msgEl.textContent = message;
  okBtn.textContent = confirmText;
  cancelBtn.textContent = cancelText;

  if (variant === 'danger') {
    okBtn.className = 'px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs sm:text-sm font-semibold shadow-sm transition';
    iconBox.className = 'w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0';
  } else if (variant === 'warning') {
    okBtn.className = 'px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs sm:text-sm font-semibold shadow-sm transition';
    iconBox.className = 'w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0';
  } else {
    okBtn.className = 'px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-semibold shadow-sm transition';
    iconBox.className = 'w-10 h-10 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center shrink-0';
  }

  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    confirmResolveFn = resolve;
  });
}

function closeConfirmModal(result) {
  const modal = document.getElementById('modal-confirm');
  if (modal) modal.classList.add('hidden');
  if (typeof confirmResolveFn === 'function') {
    const fn = confirmResolveFn;
    confirmResolveFn = null;
    fn(Boolean(result));
  }
}

/* ==========================================================================
   5. DATA ABSTRACTION LAYER (CLOUD FIRESTORE & LOCAL STORAGE FALLBACK)
   ========================================================================== */

function readLocalArray(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalArray(key, arr) {
  try {
    localStorage.setItem(key, JSON.stringify(arr));
  } catch (err) {
    safeDebugWarn('writeLocalArray', err);
  }
}

function generateId(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Mencatat aktivitas ke Audit Trail (karcis_logs)
 */
async function logActivity(aksi, detail, customTahun = null) {
  const tahunTarget = sanitizePlainText(customTahun || state.tahun || '2026', { maxLen: 4 }) || '2026';
  const cleanAksi = sanitizePlainText(aksi, { maxLen: 60 });
  const cleanDetail = sanitizePlainText(detail, { maxLen: 480 });
  const userEmail = sanitizeEmailInput(state.currentUser?.email || auth?.currentUser?.email || 'system@sikarcis.go.id') || 'system@sikarcis.go.id';
  const userUid = sanitizePlainText(state.currentUser?.uid || auth?.currentUser?.uid || '', { maxLen: 100 });

  if (state.mode === 'cloud') {
    try {
      await addDoc(collection(db, COL_LOGS), {
        tahun: String(tahunTarget),
        waktu: serverTimestamp(),
        aksi: cleanAksi,
        detail: cleanDetail,
        userEmail,
        userUid
      });
    } catch (err) {
      safeDebugWarn('logActivity', err);
    }
  } else {
    const logs = readLocalArray(LS_LOGS_KEY);
    logs.unshift({
      id: generateId('log'),
      tahun: String(tahunTarget),
      waktu: new Date().toISOString(),
      aksi: cleanAksi,
      detail: cleanDetail,
      userEmail,
      userUid
    });
    writeLocalArray(LS_LOGS_KEY, logs.slice(0, 300));
    refreshLocalState();
  }
  notifyCrossTabSync('logs');
}

/**
 * Proteksi Hak Akses Admin: Mencegah user biasa mengeksekusi fungsi perubahan sistem
 */
function requireAdmin(actionLabel = 'tindakan ini') {
  if (!state.currentUser || state.currentUser.role !== 'admin') {
    showToast(
      'error',
      'Akses Ditolak (Khusus Administrator)',
      `Akun Petugas tidak diizinkan melakukan ${actionLabel}.`
    );
    return false;
  }
  return true;
}

/* ==========================================================================
   6. AUTO-SEEDING DATA AWAL & SINKRONISASI REAL-TIME / LOCAL
   ========================================================================== */

function hasFacilitiesInitializedLocal() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(LS_FACILITIES_SEEDED_KEY) === '1';
  } catch {
    return false;
  }
}

function markFacilitiesInitializedLocal() {
  state.facilitiesSeededKnown = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_FACILITIES_SEEDED_KEY, '1');
    }
  } catch {
    // Abaikan jika localStorage penuh atau dibatasi
  }
}

async function markFacilitiesInitializedCloud() {
  markFacilitiesInitializedLocal();
  if (state.mode !== 'cloud' || !isFirebaseConfigured() || state.currentUser?.role !== 'admin') return;
  try {
    await setDoc(
      doc(db, COL_SETTINGS, 'facilities_meta'),
      {
        initialSeedDone: true,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    state.cloudMetaMarked = true;
  } catch (err) {
    safeDebugWarn('markFacilitiesInitializedCloud', err);
  }
}

async function ensureFacilitiesSeededCloud() {
  if (
    state.seedingInProgress ||
    state.cloudSeedChecked ||
    state.facilitiesSeededKnown ||
    hasFacilitiesInitializedLocal()
  ) {
    return false;
  }
  if (state.currentUser?.role !== 'admin') {
    return false;
  }

  state.seedingInProgress = true;
  try {
    const [snap, metaSnap, logsSnap, stockSnap, distSnap, reqSnap] = await Promise.all([
      getDocs(collection(db, COL_FACILITIES)),
      getDoc(doc(db, COL_SETTINGS, 'facilities_meta')).catch(() => null),
      getDocs(query(collection(db, COL_LOGS), limit(1))).catch(() => null),
      getDocs(query(collection(db, COL_STOCK), limit(1))).catch(() => null),
      getDocs(query(collection(db, COL_DISTRIBUSI), limit(1))).catch(() => null),
      getDocs(query(collection(db, COL_REQUESTS), limit(1))).catch(() => null)
    ]);

    // Jika salah satu pengecekan gagal karena jaringan/izin, batalkan seeding agar tidak menimpa data yang ada
    if (!metaSnap || !logsSnap || !stockSnap || !distSnap || !reqSnap) {
      return false;
    }

    state.cloudSeedChecked = true;

    const alreadySeededInMeta = Boolean(metaSnap.exists() && metaSnap.data()?.initialSeedDone);
    const hasHistoricalActivity =
      !logsSnap.empty || !stockSnap.empty || !distSnap.empty || !reqSnap.empty;

    // Auto-seeding hanya berjalan sekali pada database benar-benar baru;
    // jika admin menghapus semua fasilitas, kondisi ini mencegah data awal muncul kembali.
    if (!snap.empty || alreadySeededInMeta || hasHistoricalActivity) {
      if (alreadySeededInMeta) state.cloudMetaMarked = true;
      markFacilitiesInitializedLocal();
      if (!alreadySeededInMeta) {
        await markFacilitiesInitializedCloud();
      }
      return false;
    }

    const batch = writeBatch(db);
    const seededFacs = [];
    INITIAL_FACILITIES_SEED.forEach((item, idx) => {
      const facId = `fac_seed_${idx + 1}`;
      const newRef = doc(db, COL_FACILITIES, facId);
      const facData = {
        namaFasilitas: item.namaFasilitas,
        tarifSatuan: Number(item.tarifSatuan),
        kodeDefault: String(item.kodeDefault).toUpperCase(),
        batasMinimum: Number(item.batasMinimum),
        isActive: Boolean(item.isActive),
        createdAt: serverTimestamp()
      };
      batch.set(newRef, facData, { merge: true });
      seededFacs.push({ id: facId, ...facData });
    });

    if (stockSnap.empty && seededFacs.length >= 4) {
      const sampleStocks = [
        {
          id: 'stk_seed_1',
          tahun: '2026',
          facilityId: seededFacs[0].id,
          jenisFasilitas: seededFacs[0].namaFasilitas,
          tarifSatuan: seededFacs[0].tarifSatuan,
          kodeHuruf: seededFacs[0].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 1000,
          totalAwal: 1000,
          sisaStok: 900,
          angkaSisaMulai: 101,
          isReturBatch: false,
          createdAt: serverTimestamp()
        },
        {
          id: 'stk_seed_2',
          tahun: '2026',
          facilityId: seededFacs[2].id,
          jenisFasilitas: seededFacs[2].namaFasilitas,
          tarifSatuan: seededFacs[2].tarifSatuan,
          kodeHuruf: seededFacs[2].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 500,
          totalAwal: 500,
          sisaStok: 500,
          angkaSisaMulai: 1,
          isReturBatch: false,
          createdAt: serverTimestamp()
        },
        {
          id: 'stk_seed_3',
          tahun: '2026',
          facilityId: seededFacs[3].id,
          jenisFasilitas: seededFacs[3].namaFasilitas,
          tarifSatuan: seededFacs[3].tarifSatuan,
          kodeHuruf: seededFacs[3].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 500,
          totalAwal: 500,
          sisaStok: 500,
          angkaSisaMulai: 1,
          isReturBatch: false,
          createdAt: serverTimestamp()
        }
      ];
      sampleStocks.forEach((stk) => {
        const stkRef = doc(db, COL_STOCK, stk.id);
        const { id, ...stkPayload } = stk;
        batch.set(stkRef, stkPayload, { merge: true });
      });

      const distRef = doc(db, COL_DISTRIBUSI, 'dist_seed_1');
      batch.set(
        distRef,
        {
          tahun: '2026',
          stockId: 'stk_seed_1',
          facilityId: seededFacs[0].id,
          tanggal: getTodayISO(),
          jenisFasilitas: seededFacs[0].namaFasilitas,
          tarifSatuan: seededFacs[0].tarifSatuan,
          penerima: 'Budi Santoso (Loket PKL Area Timur)',
          userUid: '',
          userEmail: '',
          jumlahKeluar: 100,
          jumlahTerjual: 85,
          jumlahRetur: 15,
          totalNominal: 85 * seededFacs[0].tarifSatuan,
          seriKeluar: 'PKL 00001 - PKL 00100',
          seriTerjual: 'PKL 00001 - PKL 00085',
          seriRetur: 'PKL 00086 - PKL 00100',
          statusSetoran: 'Lunas Setor',
          catatan: 'Shift Pagi - Sisa 15 lembar telah diretur',
          createdAt: serverTimestamp()
        },
        { merge: true }
      );
    }

    batch.set(
      doc(db, COL_SETTINGS, 'facilities_meta'),
      {
        initialSeedDone: true,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );

    await batch.commit();
    state.cloudMetaMarked = true;
    markFacilitiesInitializedLocal();
    await logActivity(
      'AUTO_SEED_FASILITAS',
      'Sistem mengisi otomatis 7 jenis fasilitas awal beserta tarif retribusinya.'
    );
    return true;
  } catch (err) {
    safeDebugWarn('ensureFacilitiesSeededCloud', err);
    return false;
  } finally {
    state.seedingInProgress = false;
  }
}

async function migrateLocalDataToCloudOnce() {
  if (typeof localStorage === 'undefined') return;
  if (state.currentUser?.role !== 'admin') return;
  if (localStorage.getItem('sikarcis_cloud_migrated_v2') === '1') return;

  try {
    const [cloudFacsSnap, cloudUsersSnap, cloudMetaSnap] = await Promise.all([
      getDocs(collection(db, COL_FACILITIES)),
      getDocs(collection(db, COL_USERS)),
      getDoc(doc(db, COL_SETTINGS, 'facilities_meta')).catch(() => null)
    ]);
    const cloudHasMeta = Boolean(cloudMetaSnap && cloudMetaSnap.exists() && cloudMetaSnap.data()?.initialSeedDone);
    const cloudHasData = !cloudFacsSnap.empty || !cloudUsersSnap.empty || cloudHasMeta;

    if (cloudHasMeta || !cloudFacsSnap.empty) {
      markFacilitiesInitializedLocal();
    }

    const batch = writeBatch(db);
    let writeCount = 0;

    // 1. Unggah metadata user lokal non-dummy TANPA kata sandi jika Cloud masih kosong
    const localUsers = readLocalArray(LS_USERS_KEY);
    const existingCloudUserIds = new Set(cloudUsersSnap.docs.map((d) => d.id));
    for (const u of localUsers) {
      const cleanUser = sanitizeUserRecord(u);
      const uid = cleanUser?.uid || cleanUser?.id;
      if (!uid || uid === 'local-admin-001' || cleanUser.role === 'admin') continue;
      if (cloudHasData && existingCloudUserIds.has(uid)) continue;
      if (!cloudHasData || String(uid).startsWith('user_')) {
        const { id: _ignoredUserId, ...uploadUser } = cleanUser;
        batch.set(doc(db, COL_USERS, uid), { ...uploadUser, uid }, { merge: true });
        writeCount++;
      }
    }

    // Jika Cloud sudah pernah aktif/memiliki data, jangan unggah ulang cache fasilitas/stok/distribusi lokal
    // karena dapat memunculkan kembali item yang sudah dihapus di Cloud.
    if (!cloudHasData) {
      const localFacs = readLocalArray(LS_FACILITIES_KEY);
      for (const f of localFacs) {
        if (!f.id) continue;
        const { id, ...payload } = f;
        batch.set(doc(db, COL_FACILITIES, id), payload, { merge: true });
        writeCount++;
      }

      const localStocks = readLocalArray(LS_STOCK_KEY);
      for (const s of localStocks) {
        if (!s.id) continue;
        const { id, ...payload } = s;
        batch.set(doc(db, COL_STOCK, id), payload, { merge: true });
        writeCount++;
      }

      const localDists = readLocalArray(LS_DISTRIBUSI_KEY);
      for (const d of localDists) {
        if (!d.id) continue;
        const { id, ...payload } = d;
        batch.set(doc(db, COL_DISTRIBUSI, id), payload, { merge: true });
        writeCount++;
      }

      const localReqs = readLocalArray(LS_REQUESTS_KEY);
      for (const r of localReqs) {
        if (!r.id) continue;
        const { id, ...payload } = r;
        batch.set(doc(db, COL_REQUESTS, id), payload, { merge: true });
        writeCount++;
      }

      if (localFacs.length > 0 || hasFacilitiesInitializedLocal()) {
        batch.set(
          doc(db, COL_SETTINGS, 'facilities_meta'),
          { initialSeedDone: true, updatedAt: new Date().toISOString() },
          { merge: true }
        );
        writeCount++;
      }
    }

    if (writeCount > 0) {
      await batch.commit();
    }
    localStorage.setItem('sikarcis_cloud_migrated_v2', '1');
  } catch (err) {
    safeDebugWarn('migrateLocalDataToCloudOnce', err);
  }
}

function ensureLocalDataSeeded() {
  // Jangan membuat akun admin dengan sandi bawaan hardcoded di localStorage;
  // akun lokal dikelola lewat halaman masuk atau pendaftaran aman dengan hash PBKDF2.
  let facilities = readLocalArray(LS_FACILITIES_KEY);
  const existingStocks = readLocalArray(LS_STOCK_KEY);
  const existingDist = readLocalArray(LS_DISTRIBUSI_KEY);
  const existingLogs = readLocalArray(LS_LOGS_KEY);
  const alreadyInitialized =
    hasFacilitiesInitializedLocal() ||
    existingStocks.length > 0 ||
    existingDist.length > 0 ||
    existingLogs.length > 0;

  if (facilities.length > 0) {
    markFacilitiesInitializedLocal();
  } else if (!alreadyInitialized) {
    const nowIso = new Date().toISOString();
    facilities = INITIAL_FACILITIES_SEED.map((item, idx) => ({
      id: `fac_seed_${idx + 1}`,
      namaFasilitas: item.namaFasilitas,
      tarifSatuan: Number(item.tarifSatuan),
      kodeDefault: String(item.kodeDefault).toUpperCase(),
      batasMinimum: Number(item.batasMinimum),
      isActive: Boolean(item.isActive),
      createdAt: nowIso
    }));
    writeLocalArray(LS_FACILITIES_KEY, facilities);
    markFacilitiesInitializedLocal();

    // Seed contoh Batch Stok awal di TA 2026 agar fitur pengeluaran & cetak langsung siap diuji
    if (existingStocks.length === 0 && facilities.length >= 3) {
      const sampleStocks = [
        {
          id: 'stk_seed_1',
          tahun: '2026',
          facilityId: facilities[0].id,
          jenisFasilitas: facilities[0].namaFasilitas,
          tarifSatuan: facilities[0].tarifSatuan,
          kodeHuruf: facilities[0].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 1000,
          totalAwal: 1000,
          sisaStok: 900,
          angkaSisaMulai: 101,
          isReturBatch: false,
          createdAt: nowIso
        },
        {
          id: 'stk_seed_2',
          tahun: '2026',
          facilityId: facilities[2].id,
          jenisFasilitas: facilities[2].namaFasilitas,
          tarifSatuan: facilities[2].tarifSatuan,
          kodeHuruf: facilities[2].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 500,
          totalAwal: 500,
          sisaStok: 500,
          angkaSisaMulai: 1,
          isReturBatch: false,
          createdAt: nowIso
        },
        {
          id: 'stk_seed_3',
          tahun: '2026',
          facilityId: facilities[3].id,
          jenisFasilitas: facilities[3].namaFasilitas,
          tarifSatuan: facilities[3].tarifSatuan,
          kodeHuruf: facilities[3].kodeDefault,
          angkaMulai: 1,
          angkaSampai: 500,
          totalAwal: 500,
          sisaStok: 500,
          angkaSisaMulai: 1,
          isReturBatch: false,
          createdAt: nowIso
        }
      ];
      writeLocalArray(LS_STOCK_KEY, sampleStocks);

      // Seed 1 contoh transaksi distribusi awal
      const existingDist = readLocalArray(LS_DISTRIBUSI_KEY);
      if (existingDist.length === 0) {
        writeLocalArray(LS_DISTRIBUSI_KEY, [
          {
            id: 'dist_seed_1',
            tahun: '2026',
            stockId: 'stk_seed_1',
            facilityId: facilities[0].id,
            tanggal: getTodayISO(),
            jenisFasilitas: facilities[0].namaFasilitas,
            tarifSatuan: facilities[0].tarifSatuan,
            penerima: 'Budi Santoso (Loket PKL Area Timur)',
            userUid: '',
            userEmail: '',
            jumlahKeluar: 100,
            jumlahTerjual: 85,
            jumlahRetur: 15,
            totalNominal: 85 * facilities[0].tarifSatuan,
            seriKeluar: 'PKL 00001 - PKL 00100',
            seriTerjual: 'PKL 00001 - PKL 00085',
            seriRetur: 'PKL 00086 - PKL 00100',
            statusSetoran: 'Lunas Setor',
            catatan: 'Shift Pagi - Sisa 15 lembar telah diretur',
            createdAt: nowIso
          }
        ]);
      }
    }
  } else {
    markFacilitiesInitializedLocal();
  }
}

function refreshLocalState() {
  ensureLocalDataSeeded();
  const tahun = String(state.tahun);

  const allFacs = readLocalArray(LS_FACILITIES_KEY);
  state.facilities = allFacs.sort((a, b) =>
    String(a.namaFasilitas || '').localeCompare(String(b.namaFasilitas || ''), 'id')
  );

  const allStocks = readLocalArray(LS_STOCK_KEY).filter((s) => String(s.tahun) === tahun);
  state.stocks = allStocks.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));

  const allDist = readLocalArray(LS_DISTRIBUSI_KEY).filter((d) => String(d.tahun) === tahun);
  state.distributions = allDist.sort((a, b) => {
    const dateCmp = String(b.tanggal || '').localeCompare(String(a.tanggal || ''));
    if (dateCmp !== 0) return dateCmp;
    return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
  });

  const allLogs =
    state.currentUser?.role === 'admin'
      ? readLocalArray(LS_LOGS_KEY).filter((l) => String(l.tahun || tahun) === tahun)
      : [];
  state.logs = allLogs.sort((a, b) => getTimestampMillis(b.waktu) - getTimestampMillis(a.waktu));

  const allUsers =
    state.currentUser?.role === 'admin'
      ? readLocalArray(LS_USERS_KEY).map((u) => sanitizeUserRecord({ ...u, id: u.uid || u.id }))
      : [];
  state.users = allUsers.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
  if (state.currentUser) {
    const rawUsers = readLocalArray(LS_USERS_KEY);
    const meLocal = rawUsers.find(
      (u) =>
        (u.uid && state.currentUser.uid && u.uid === state.currentUser.uid) ||
        String(u.email || '').toLowerCase() === String(state.currentUser.email || '').toLowerCase()
    );
    if (meLocal) {
      const cleanMe = sanitizeUserRecord(meLocal);
      state.currentUser = { ...state.currentUser, ...cleanMe, uid: cleanMe.uid || state.currentUser.uid };
    }
  }

  const allReqs = readLocalArray(LS_REQUESTS_KEY).filter((r) => String(r.tahun || tahun) === tahun);
  state.requests = allReqs.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));

  state.loaded = {
    facilities: true,
    stocks: true,
    distributions: true,
    logs: true,
    users: true,
    requests: true
  };

  checkInitialSkeletonDismiss();
  renderAllViews();
}

function getSyncBroadcastChannel() {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!state.sync.channel) {
    try {
      state.sync.channel = new BroadcastChannel('sikarcis_sync_v1');
      state.sync.channel.onmessage = (event) => {
        const msg = event?.data;
        if (!msg || msg.type !== 'data-updated') return;
        if (state.mode === 'cloud') {
          syncCloudDataSilently(true);
        } else {
          refreshLocalState();
        }
      };
    } catch {
      return null;
    }
  }
  return state.sync.channel;
}

function notifyCrossTabSync(scope = 'all') {
  try {
    const ch = getSyncBroadcastChannel();
    if (ch) {
      ch.postMessage({ type: 'data-updated', scope, tahun: state.tahun, ts: Date.now() });
    }
  } catch {
    // Abaikan jika BroadcastChannel tidak tersedia
  }
}

function normalizeFingerprintValue(val) {
  if (val && typeof val.toMillis === 'function') return val.toMillis();
  if (val && typeof val === 'object' && typeof val.seconds === 'number') {
    return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1e6);
  }
  if (Array.isArray(val)) return val.map(normalizeFingerprintValue);
  if (val && typeof val === 'object') {
    const out = {};
    Object.keys(val)
      .sort()
      .forEach((k) => {
        out[k] = normalizeFingerprintValue(val[k]);
      });
    return out;
  }
  return val ?? null;
}

function buildCollectionFingerprint(items) {
  return JSON.stringify((items || []).map(normalizeFingerprintValue));
}

function pruneSelectedLogIds() {
  if (!(state.selectedLogIds instanceof Set)) {
    state.selectedLogIds = new Set();
    return;
  }
  const validIds = new Set(state.logs.map((l) => l.id));
  Array.from(state.selectedLogIds).forEach((id) => {
    if (!validIds.has(id)) state.selectedLogIds.delete(id);
  });
}

function stopAutoSyncLoop() {
  if (state.sync.timer) {
    clearInterval(state.sync.timer);
    state.sync.timer = null;
  }
  if (state.sync.retryTimer) {
    clearTimeout(state.sync.retryTimer);
    state.sync.retryTimer = null;
  }
}

function scheduleCloudReconnect() {
  if (!isFirebaseConfigured() || state.sync.retryTimer) return;
  state.sync.retryTimer = setTimeout(() => {
    state.sync.retryTimer = null;
    if (isFirebaseConfigured()) {
      state.mode = 'cloud';
      attachRealtimeListeners();
      syncCloudDataSilently(true);
    }
  }, 4000);
}

function applySyncedUsersState(items) {
  const sanitizedItems = (items || []).map((u) => sanitizeUserRecord(u));
  const isAdmin = state.currentUser?.role === 'admin';
  state.users = isAdmin ? sanitizedItems : [];
  if (isAdmin && state.mode === 'local') {
    // Dalam mode cloud jangan simpan daftar seluruh user ke localStorage
  }
  state.loaded.users = true;
  if (state.currentUser && sanitizedItems.length > 0) {
    const me = sanitizedItems.find(
      (u) =>
        (u.uid && state.currentUser.uid && u.uid === state.currentUser.uid) ||
        String(u.email || '').toLowerCase() === String(state.currentUser.email || '').toLowerCase()
    );
    if (state.currentUser.role !== 'admin' && (!me || me.status !== 'approved')) {
      localStorage.removeItem(LS_SESSION_KEY);
      if (state.mode === 'cloud' && auth) {
        signOut(auth).catch(() => {});
      }
      window.location.replace('./index.html');
      return false;
    }
    if (me) {
      state.currentUser = { ...state.currentUser, ...me, uid: me.uid || state.currentUser.uid };
      try {
        localStorage.setItem(LS_SESSION_KEY, JSON.stringify(toSessionSummary(state.currentUser)));
      } catch {
        // Abaikan quota storage error
      }
      if (typeof applyUserProfileHeaderUI === 'function') {
        applyUserProfileHeaderUI();
      }
    }
  }
  return true;
}

async function syncCloudDataSilently(force = false) {
  if (state.mode !== 'cloud' || !isFirebaseConfigured()) return;
  if (!state.currentUser || !auth?.currentUser) return;
  if (state.sync.inFlight) return;
  if (!force && typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

  state.sync.inFlight = true;
  const tahun = String(state.tahun);
  const seqAtStart = state.sync.mutationSeq;
  const isAdmin = state.currentUser.role === 'admin';
  const myUid = state.currentUser.uid;

  try {
    const distQuery = isAdmin
      ? query(collection(db, COL_DISTRIBUSI), where('tahun', '==', tahun))
      : query(collection(db, COL_DISTRIBUSI), where('userUid', '==', myUid));
    const reqQuery = isAdmin
      ? query(collection(db, COL_REQUESTS), where('tahun', '==', tahun))
      : query(collection(db, COL_REQUESTS), where('userUid', '==', myUid));

    const [facSnap, stockSnap, distSnap, logsSnap, usersOrSelfSnap, reqSnap] = await Promise.all([
      getDocs(collection(db, COL_FACILITIES)),
      getDocs(query(collection(db, COL_STOCK), where('tahun', '==', tahun))),
      getDocs(distQuery),
      isAdmin ? getDocs(query(collection(db, COL_LOGS), where('tahun', '==', tahun))) : Promise.resolve(null),
      isAdmin ? getDocs(collection(db, COL_USERS)) : getDoc(doc(db, COL_USERS, myUid)),
      getDocs(reqQuery)
    ]);

    // Pastikan state.tahun belum berubah dan tidak ada mutasi baru yang berjalan saat fetch berlangsung
    if (String(state.tahun) !== tahun || state.sync.mutationSeq !== seqAtStart) return;

    const facItems = facSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(a.namaFasilitas || '').localeCompare(String(b.namaFasilitas || ''), 'id'));
    const stockItems = stockSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
    const distItems = distSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((d) => String(d.tahun || tahun) === tahun)
      .sort((a, b) => {
        const dCmp = String(b.tanggal || '').localeCompare(String(a.tanggal || ''));
        return dCmp !== 0 ? dCmp : getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
      });
    const logItems = logsSnap
      ? logsSnap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => getTimestampMillis(b.waktu) - getTimestampMillis(a.waktu))
      : [];
    const userItems = isAdmin
      ? usersOrSelfSnap.docs
          .map((d) => sanitizeUserRecord({ id: d.id, uid: d.id, ...d.data() }))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
      : usersOrSelfSnap && usersOrSelfSnap.exists()
        ? [sanitizeUserRecord({ id: usersOrSelfSnap.id, uid: usersOrSelfSnap.id, ...usersOrSelfSnap.data() })]
        : [];
    const reqItems = reqSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((r) => String(r.tahun || tahun) === tahun)
      .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));

    let viewNeedsRefresh = false;

    const fpFac = buildCollectionFingerprint(facItems);
    if (fpFac !== state.sync.fingerprints.facilities) {
      state.sync.fingerprints.facilities = fpFac;
      state.facilities = facItems;
      writeLocalArray(LS_FACILITIES_KEY, facItems);
      state.loaded.facilities = true;
      populateFacilitySelects();
      viewNeedsRefresh = true;
    }

    const fpStock = buildCollectionFingerprint(stockItems);
    if (fpStock !== state.sync.fingerprints.stocks) {
      state.sync.fingerprints.stocks = fpStock;
      state.stocks = stockItems;
      writeLocalArray(LS_STOCK_KEY, stockItems);
      state.loaded.stocks = true;
      populateDistStockSelect();
      viewNeedsRefresh = true;
    }

    const fpDist = buildCollectionFingerprint(distItems);
    if (fpDist !== state.sync.fingerprints.distributions) {
      state.sync.fingerprints.distributions = fpDist;
      state.distributions = distItems;
      writeLocalArray(LS_DISTRIBUSI_KEY, distItems);
      state.loaded.distributions = true;
      viewNeedsRefresh = true;
    }

    if (isAdmin) {
      const fpLogs = buildCollectionFingerprint(logItems);
      if (fpLogs !== state.sync.fingerprints.logs) {
        state.sync.fingerprints.logs = fpLogs;
        state.logs = logItems;
        writeLocalArray(LS_LOGS_KEY, logItems);
        state.loaded.logs = true;
        pruneSelectedLogIds();
        renderAuditLogsUI();
      }
    }

    const fpUsers = buildCollectionFingerprint(userItems);
    if (fpUsers !== state.sync.fingerprints.users) {
      state.sync.fingerprints.users = fpUsers;
      const keepSession = applySyncedUsersState(userItems);
      if (!keepSession) return;
      if (isAdmin) {
        populatePetugasDatalist();
        renderUsersView();
        renderDashboardAlerts();
      } else {
        populateUserRequestKarcisSelect();
        renderUserPortalView();
      }
    }

    const fpReq = buildCollectionFingerprint(reqItems);
    if (fpReq !== state.sync.fingerprints.requests) {
      state.sync.fingerprints.requests = fpReq;
      state.requests = reqItems;
      writeLocalArray(LS_REQUESTS_KEY, reqItems);
      state.loaded.requests = true;
      if (isAdmin) {
        renderAdminRequestsQueue();
        renderDashboardAlerts();
      }
      renderUserPortalView();
    }

    checkInitialSkeletonDismiss();
    if (viewNeedsRefresh) {
      renderAllViews();
    }
  } catch (err) {
    safeDebugWarn('syncCloudDataSilently', err);
  } finally {
    state.sync.inFlight = false;
  }
}

function startAutoSyncLoop() {
  stopAutoSyncLoop();
  getSyncBroadcastChannel();

  if (typeof window !== 'undefined' && !state.sync.hooksBound) {
    state.sync.hooksBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (state.mode === 'cloud') {
          syncCloudDataSilently(true);
        } else if (isFirebaseConfigured()) {
          scheduleCloudReconnect();
        }
      }
    });
    window.addEventListener('focus', () => {
      if (state.mode === 'cloud') {
        syncCloudDataSilently(true);
      }
    });
    window.addEventListener('online', () => {
      if (isFirebaseConfigured()) {
        if (state.mode !== 'cloud') {
          state.mode = 'cloud';
          attachRealtimeListeners();
        }
        syncCloudDataSilently(true);
      }
    });
    window.addEventListener('sikarcis-force-sync', () => {
      if (isFirebaseConfigured()) {
        if (state.mode !== 'cloud') {
          state.mode = 'cloud';
          attachRealtimeListeners();
        }
        syncCloudDataSilently(true);
      } else {
        refreshLocalState();
      }
    });
    window.addEventListener('sikarcis-native-resume', () => {
      if (state.mode === 'cloud') {
        syncCloudDataSilently(true);
      } else if (isFirebaseConfigured()) {
        scheduleCloudReconnect();
      }
    });
  }

  if (state.mode === 'cloud') {
    state.sync.timer = setInterval(() => {
      syncCloudDataSilently(false);
    }, 3500);
  }
}

function detachAllListeners() {
  Object.keys(state.unsubscribers).forEach((key) => {
    if (typeof state.unsubscribers[key] === 'function') {
      state.unsubscribers[key]();
      state.unsubscribers[key] = null;
    }
  });
  stopAutoSyncLoop();
}

function switchToLocalFallbackMode(reason = '') {
  if (isFirebaseConfigured()) {
    safeDebugWarn('switchToLocalFallbackMode:cloud-retry', { code: reason });
    scheduleCloudReconnect();
    return;
  }
  if (state.mode === 'local') return;
  safeDebugWarn('switchToLocalFallbackMode:local');
  detachAllListeners();
  state.mode = 'local';
  refreshLocalState();
}

function attachRealtimeListeners() {
  detachAllListeners();

  if (state.mode === 'local') {
    refreshLocalState();
    startAutoSyncLoop();
    return;
  }

  if (!state.currentUser || !auth?.currentUser) return;

  state.sync.fingerprints = {};
  const tahun = String(state.tahun);
  const isAdmin = state.currentUser.role === 'admin';
  const myUid = state.currentUser.uid;

  // 1. Listener karcis_facilities (dapat dibaca Admin & User disetujui)
  state.unsubscribers.facilities = onSnapshot(
    collection(db, COL_FACILITIES),
    async (snapshot) => {
      if (!snapshot.empty) {
        state.cloudSeedChecked = true;
        markFacilitiesInitializedLocal();
        if (!state.cloudMetaMarked && isAdmin) {
          markFacilitiesInitializedCloud();
        }
      } else if (isAdmin && !state.cloudSeedChecked && !state.seedingInProgress) {
        const didSeed = await ensureFacilitiesSeededCloud();
        if (didSeed) return;
      }

      const items = [];
      snapshot.forEach((docSnap) => {
        items.push({ id: docSnap.id, ...docSnap.data() });
      });
      items.sort((a, b) =>
        String(a.namaFasilitas || '').localeCompare(String(b.namaFasilitas || ''), 'id')
      );
      state.sync.fingerprints.facilities = buildCollectionFingerprint(items);
      state.facilities = items;
      writeLocalArray(LS_FACILITIES_KEY, items);
      state.loaded.facilities = true;
      checkInitialSkeletonDismiss();
      populateFacilitySelects();
      renderAllViews();
    },
    (err) => {
      safeDebugWarn('listener:facilities', err);
      scheduleCloudReconnect();
    }
  );

  // 2. Listener karcis_stock (read-only bagi User untuk melihat ketersediaan seri karcis)
  const stockQ = query(collection(db, COL_STOCK), where('tahun', '==', tahun));
  state.unsubscribers.stocks = onSnapshot(
    stockQ,
    (snapshot) => {
      const items = [];
      snapshot.forEach((docSnap) => {
        items.push({ id: docSnap.id, ...docSnap.data() });
      });
      items.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
      state.sync.fingerprints.stocks = buildCollectionFingerprint(items);
      state.stocks = items;
      writeLocalArray(LS_STOCK_KEY, items);
      state.loaded.stocks = true;
      checkInitialSkeletonDismiss();
      if (isAdmin) populateDistStockSelect();
      renderAllViews();
    },
    (err) => {
      safeDebugWarn('listener:stocks', err);
      scheduleCloudReconnect();
    }
  );

  // 3. Listener karcis_distribusi (User HANYA membaca miliknya sendiri sesuai Security Rules)
  const distQ = isAdmin
    ? query(collection(db, COL_DISTRIBUSI), where('tahun', '==', tahun))
    : query(collection(db, COL_DISTRIBUSI), where('userUid', '==', myUid));
  state.unsubscribers.distributions = onSnapshot(
    distQ,
    (snapshot) => {
      const items = [];
      snapshot.forEach((docSnap) => {
        const d = { id: docSnap.id, ...docSnap.data() };
        if (String(d.tahun || tahun) === tahun) {
          items.push(d);
        }
      });
      items.sort((a, b) => {
        const dCmp = String(b.tanggal || '').localeCompare(String(a.tanggal || ''));
        if (dCmp !== 0) return dCmp;
        return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
      });
      state.sync.fingerprints.distributions = buildCollectionFingerprint(items);
      state.distributions = items;
      writeLocalArray(LS_DISTRIBUSI_KEY, items);
      state.loaded.distributions = true;
      checkInitialSkeletonDismiss();
      renderAllViews();
    },
    (err) => {
      safeDebugWarn('listener:distribusi', err);
      scheduleCloudReconnect();
    }
  );

  // 4. Listener karcis_logs (Eksklusif Admin)
  if (isAdmin) {
    const logsQ = query(collection(db, COL_LOGS), where('tahun', '==', tahun));
    state.unsubscribers.logs = onSnapshot(
      logsQ,
      (snapshot) => {
        const items = [];
        snapshot.forEach((docSnap) => {
          items.push({ id: docSnap.id, ...docSnap.data() });
        });
        items.sort((a, b) => getTimestampMillis(b.waktu) - getTimestampMillis(a.waktu));
        state.sync.fingerprints.logs = buildCollectionFingerprint(items);
        state.logs = items;
        writeLocalArray(LS_LOGS_KEY, items);
        state.loaded.logs = true;
        pruneSelectedLogIds();
        checkInitialSkeletonDismiss();
        renderAuditLogsUI();
      },
      (err) => {
        safeDebugWarn('listener:logs', err);
        scheduleCloudReconnect();
      }
    );
  } else {
    state.logs = [];
    state.loaded.logs = true;
  }

  // 5. Listener karcis_users (Admin membaca daftar seluruh akun; User HANYA membaca profilnya sendiri)
  if (isAdmin) {
    state.unsubscribers.users = onSnapshot(
      collection(db, COL_USERS),
      (snapshot) => {
        const items = [];
        snapshot.forEach((docSnap) => {
          items.push(sanitizeUserRecord({ id: docSnap.id, uid: docSnap.id, ...docSnap.data() }));
        });
        items.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
        state.sync.fingerprints.users = buildCollectionFingerprint(items);
        if (!applySyncedUsersState(items)) return;
        checkInitialSkeletonDismiss();
        populatePetugasDatalist();
        populateFacilitySelects();
        renderUsersView();
        renderDashboardAlerts();
      },
      (err) => {
        safeDebugWarn('listener:users', err);
        scheduleCloudReconnect();
      }
    );
  } else {
    state.unsubscribers.users = onSnapshot(
      doc(db, COL_USERS, myUid),
      (docSnap) => {
        const items = docSnap.exists()
          ? [sanitizeUserRecord({ id: docSnap.id, uid: docSnap.id, ...docSnap.data() })]
          : [];
        state.sync.fingerprints.users = buildCollectionFingerprint(items);
        if (!applySyncedUsersState(items)) return;
        checkInitialSkeletonDismiss();
        populateFacilitySelects();
        renderUserPortalView();
      },
      (err) => {
        safeDebugWarn('listener:self-user', err);
        scheduleCloudReconnect();
      }
    );
  }

  // 6. Listener karcis_requests (User HANYA membaca pengajuan miliknya sendiri)
  const reqQ = isAdmin
    ? query(collection(db, COL_REQUESTS), where('tahun', '==', tahun))
    : query(collection(db, COL_REQUESTS), where('userUid', '==', myUid));
  state.unsubscribers.requests = onSnapshot(
    reqQ,
    (snapshot) => {
      const items = [];
      snapshot.forEach((docSnap) => {
        const r = { id: docSnap.id, ...docSnap.data() };
        if (String(r.tahun || tahun) === tahun) {
          items.push(r);
        }
      });
      items.sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
      state.sync.fingerprints.requests = buildCollectionFingerprint(items);
      state.requests = items;
      writeLocalArray(LS_REQUESTS_KEY, items);
      state.loaded.requests = true;
      checkInitialSkeletonDismiss();
      if (isAdmin) {
        renderAdminRequestsQueue();
        renderDashboardAlerts();
      }
      renderUserPortalView();
    },
    (err) => {
      safeDebugWarn('listener:requests', err);
      scheduleCloudReconnect();
    }
  );

  // 7. Listener karcis_settings/signatories (Eksklusif Admin)
  if (isAdmin) {
    state.unsubscribers.settings = onSnapshot(
      doc(db, COL_SETTINGS, 'signatories'),
      (docSnap) => {
        if (!docSnap.exists()) return;
        const data = docSnap.data() || {};
        const cfg = { ...DEFAULT_SIGNATORIES, ...data };
        try {
          localStorage.setItem(LS_SIGNATORIES_KEY, JSON.stringify(cfg));
        } catch {}
        const fieldMap = {
          'sig-instansi': cfg.instansi,
          'sig-kota': cfg.kota,
          'sig-mengetahui-jabatan': cfg.mengetahuiJabatan,
          'sig-mengetahui-nama': cfg.mengetahuiNama,
          'sig-mengetahui-nip': cfg.mengetahuiNip,
          'sig-pengelola-jabatan': cfg.pengelolaJabatan,
          'sig-pengelola-nama': cfg.pengelolaNama,
          'sig-pengelola-nip': cfg.pengelolaNip
        };
        Object.entries(fieldMap).forEach(([id, val]) => {
          const el = document.getElementById(id);
          if (el && document.activeElement !== el) {
            el.value = val || '';
          }
        });
        applySignatoriesToPrintDOM(cfg);
      },
      () => {
        // Abaikan jika dokumen pengaturan belum dibuat
      }
    );
  }

  startAutoSyncLoop();
}

function checkInitialSkeletonDismiss() {
  const skeleton = document.getElementById('initial-skeleton');
  const viewsContainer = document.getElementById('views-container');
  if (state.loaded.facilities && state.loaded.stocks && state.loaded.distributions) {
    if (skeleton) skeleton.classList.add('hidden');
    if (viewsContainer) viewsContainer.classList.remove('hidden');
  }
}

/* ==========================================================================
   7. AUTH GUARD, ROLE ENFORCEMENT & NAVIGASI SPA
   ========================================================================== */

function hideAuthGuardScreen() {
  const guard = document.getElementById('auth-guard-screen');
  if (guard) guard.classList.add('hidden');
}

function applyUserProfileHeaderUI() {
  const user = state.currentUser;
  if (!user) return;

  const isAdmin = user.role === 'admin';
  const roleBadge = document.getElementById('sidebar-role-badge');
  const avatarEl = document.getElementById('user-avatar-initial');
  const nameEl = document.getElementById('user-name-display');
  const roleEl = document.getElementById('user-role-display');

  const initial = String(user.nama || user.email || 'U')
    .trim()
    .charAt(0)
    .toUpperCase();
  if (avatarEl) {
    avatarEl.textContent = initial;
    avatarEl.className = isAdmin
      ? 'w-8 h-8 rounded-xl bg-blue-700 text-white text-xs font-bold flex items-center justify-center shrink-0'
      : 'w-8 h-8 rounded-xl bg-emerald-600 text-white text-xs font-bold flex items-center justify-center shrink-0';
  }
  if (nameEl) nameEl.textContent = user.nama || user.email;
  if (roleEl) {
    roleEl.textContent = isAdmin ? 'Administrator Utama' : `Petugas • ${user.unitTugas || 'Lapangan'}`;
    roleEl.className = isAdmin
      ? 'text-[10px] text-blue-700 font-bold truncate'
      : 'text-[10px] text-emerald-600 font-semibold truncate';
  }

  if (roleBadge) {
    roleBadge.textContent = isAdmin ? 'ADMIN' : 'PETUGAS';
    roleBadge.className = isAdmin
      ? 'text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/30'
      : 'text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
  }

  if (!isAdmin) {
    const welcomeName = document.getElementById('portal-user-welcome-name');
    const unitLabel = document.getElementById('portal-user-unit-label');
    if (welcomeName) welcomeName.textContent = user.nama || user.email;
    if (unitLabel) unitLabel.textContent = user.unitTugas || 'Petugas Retribusi Lapangan';
  }
}

function removeAdminDomForRegularUser() {
  const adminDomIds = [
    'admin-nav-group',
    'admin-audit-group',
    'btn-topbar-lowstock',
    'view-dashboard',
    'view-distribusi',
    'view-stok',
    'view-fasilitas',
    'view-users',
    'view-laporan',
    'modal-approve-request',
    'modal-reject-request',
    'modal-notifications',
    'modal-logs',
    'modal-facility',
    'modal-edit-stock',
    'modal-user-facilities',
    'modal-admin-create-user'
  ];
  adminDomIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.remove();
  });
}

function getRequestedRouteView() {
  try {
    if (typeof location === 'undefined') return '';
    const params = new URLSearchParams(location.search || '');
    const qView = sanitizePlainText(params.get('view') || '', { maxLen: 32 }).toLowerCase();
    const hView = sanitizePlainText(String(location.hash || '').replace(/^#\/?/, ''), { maxLen: 32 }).toLowerCase();
    return qView || hView || '';
  } catch {
    return '';
  }
}

function applyRoleAccessUI() {
  const user = state.currentUser;
  if (!user) return;

  applyUserProfileHeaderUI();

  const isAdmin = user.role === 'admin';
  const adminNav = document.getElementById('admin-nav-group');
  const userNav = document.getElementById('user-nav-group');
  const adminAudit = document.getElementById('admin-audit-group');
  const topbarLowstockBtn = document.getElementById('btn-topbar-lowstock');
  const requestedView = getRequestedRouteView();

  if (isAdmin) {
    if (adminNav) adminNav.classList.remove('hidden');
    if (adminAudit) adminAudit.classList.remove('hidden');
    if (topbarLowstockBtn) topbarLowstockBtn.classList.remove('hidden');
    if (userNav) userNav.classList.add('hidden');
    const validAdminViews = ['dashboard', 'distribusi', 'stok', 'fasilitas', 'users', 'laporan'];
    switchView(validAdminViews.includes(requestedView) ? requestedView : 'dashboard');
  } else {
    // ROLE USER / PETUGAS: Hapus komponen Admin dari DOM & blokir rute Admin
    removeAdminDomForRegularUser();
    if (userNav) userNav.classList.remove('hidden');
    if (requestedView && requestedView !== 'portal-user') {
      showToast(
        'error',
        'Akses Rute Ditolak (Khusus Administrator)',
        'Halaman tersebut hanya dapat diakses oleh Administrator.'
      );
      try {
        const cleanUrl = new URL(location.href);
        cleanUrl.searchParams.delete('view');
        cleanUrl.hash = '';
        history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search);
      } catch {}
    }
    switchView('portal-user');
  }
}

const VIEW_METADATA = {
  dashboard: {
    title: 'Dashboard',
    subtitle: 'Ringkasan stok, pengeluaran karcis, dan realisasi retribusi'
  },
  distribusi: {
    title: 'Pengeluaran Karcis',
    subtitle: 'Catat pengeluaran karcis ke petugas dan rekonsiliasi setoran'
  },
  stok: {
    title: 'Stok Karcis',
    subtitle: 'Input batch karcis baru dan pantau sisa stok (1 Bendel = 100 Lbr)'
  },
  fasilitas: {
    title: 'Fasilitas & Tarif',
    subtitle: 'Atur daftar fasilitas, tarif satuan karcis, dan kode serinya'
  },
  users: {
    title: 'Akun Petugas',
    subtitle: 'Setujui atau tolak pendaftaran akun baru dari petugas'
  },
  laporan: {
    title: 'Laporan & Cetak',
    subtitle: 'Cetak rekapitulasi pemasukan & pengeluaran atau download Excel'
  },
  'portal-user': {
    title: 'Portal Petugas',
    subtitle: 'Ajukan permintaan karcis, setoran, dan pengembalian sisa'
  }
};

export function switchView(viewName) {
  if (!state.currentUser) return;

  // Proteksi navigasi: User hanya boleh membuka 'portal-user'
  if (state.currentUser.role !== 'admin' && viewName !== 'portal-user') {
    showToast('error', 'Akses Ditolak (Khusus Administrator)', 'Akun Petugas hanya dapat mengakses Portal Petugas.');
    viewName = 'portal-user';
  }

  state.activeView = viewName;

  // Toggle section visibility
  document.querySelectorAll('.view-section').forEach((sec) => {
    if (sec.id === `view-${viewName}`) {
      sec.classList.remove('hidden');
    } else {
      sec.classList.add('hidden');
    }
  });

  // Update active nav item styling
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    const navTarget = btn.getAttribute('data-nav');
    if (navTarget === viewName) {
      btn.className =
        'nav-item w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold transition bg-blue-700 text-white shadow-sm';
    } else {
      btn.className =
        'nav-item w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium text-slate-300 hover:text-white hover:bg-slate-800/80 transition';
    }
  });

  // Update topbar title & subtitle
  const meta = VIEW_METADATA[viewName] || VIEW_METADATA.dashboard;
  const titleEl = document.getElementById('topbar-title');
  const subtitleEl = document.getElementById('topbar-subtitle');
  if (titleEl) titleEl.textContent = meta.title;
  if (subtitleEl) subtitleEl.textContent = meta.subtitle;

  closeMobileSidebar();

  if (viewName === 'dashboard') {
    updateCharts();
  } else if (viewName === 'laporan') {
    renderReportView();
  } else if (viewName === 'portal-user') {
    renderUserPortalView();
  }
}

function openMobileSidebar() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('mobile-sidebar-backdrop');
  if (sidebar) sidebar.classList.remove('-translate-x-full');
  if (backdrop) backdrop.classList.remove('hidden');
}

function closeMobileSidebar() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('mobile-sidebar-backdrop');
  if (sidebar) sidebar.classList.add('-translate-x-full');
  if (backdrop) backdrop.classList.add('hidden');
}

/* ==========================================================================
   8. RENDER KOORDINATOR, DROPDOWN DINAMIS & DASHBOARD ANALITIK
   ========================================================================== */

function updateYearLabels() {
  document.querySelectorAll('.kpi-year-label').forEach((el) => {
    el.textContent = state.tahun;
  });
}

function normalizeFacilityName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normalizeKodeSeri(kode) {
  return String(kode || '').trim().toUpperCase();
}

function findFacilityByName(name) {
  const target = normalizeFacilityName(name);
  if (!target) return null;
  return state.facilities.find((f) => normalizeFacilityName(f.namaFasilitas) === target) || null;
}

function findFacilityByNameAndKode(name, kodeHuruf) {
  const targetName = normalizeFacilityName(name);
  const targetKode = normalizeKodeSeri(kodeHuruf);
  if (!targetName) return null;
  if (!targetKode) return findFacilityByName(name);
  return (
    state.facilities.find(
      (f) =>
        normalizeFacilityName(f.namaFasilitas) === targetName &&
        normalizeKodeSeri(f.kodeDefault) === targetKode
    ) || null
  );
}

function hasDuplicateFacilityName(name) {
  const target = normalizeFacilityName(name);
  if (!target) return false;
  let count = 0;
  for (const f of state.facilities) {
    if (normalizeFacilityName(f.namaFasilitas) === target) {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}

function findExistingStockGroupByNameAndKode(name, kodeHuruf) {
  const targetName = normalizeFacilityName(name);
  const targetKode = normalizeKodeSeri(kodeHuruf);
  if (!targetName || !targetKode) return null;
  const facById = new Map(state.facilities.map((f) => [f.id, f]));
  return (
    state.stocks.find((s) => {
      const linkedFac = facById.get(s.facilityId);
      const sName = normalizeFacilityName(linkedFac?.namaFasilitas || s.jenisFasilitas);
      const sKode = normalizeKodeSeri(s.kodeHuruf || linkedFac?.kodeDefault);
      return sName === targetName && sKode === targetKode;
    }) || null
  );
}

function suggestKodeFromFacilityName(name) {
  const words = String(name || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0].slice(0, 3);
  if (words.length === 2) return (words[0].slice(0, 2) + words[1].slice(0, 1)).slice(0, 3);
  return words
    .map((w) => w[0])
    .join('')
    .slice(0, 4);
}

export function isFacilityAllowedForUser(userObj, facilityId, namaFasilitas = '') {
  if (!userObj) return false;
  if (userObj.role === 'admin') return true;
  const ids = Array.isArray(userObj.allowedFacilityIds) ? userObj.allowedFacilityIds : [];
  const names = Array.isArray(userObj.allowedFacilityNames)
    ? userObj.allowedFacilityNames.map((n) => normalizeFacilityName(n)).filter(Boolean)
    : [];
  if (ids.length === 0 && names.length === 0) return false;
  if (facilityId && ids.includes(facilityId)) return true;
  const normTarget = normalizeFacilityName(namaFasilitas);
  if (normTarget && names.includes(normTarget)) return true;
  const matchedById = state.facilities.find((f) => ids.includes(f.id));
  if (matchedById && normTarget && normalizeFacilityName(matchedById.namaFasilitas) === normTarget) {
    return true;
  }
  return false;
}

export function getUserAssignedFacilitiesSummary(userObj) {
  if (!userObj || userObj.role === 'admin') return ['Semua Fasilitas'];
  const ids = new Set(Array.isArray(userObj.allowedFacilityIds) ? userObj.allowedFacilityIds : []);
  const namesSet = new Set(
    Array.isArray(userObj.allowedFacilityNames)
      ? userObj.allowedFacilityNames.map((n) => String(n || '').trim()).filter(Boolean)
      : []
  );
  state.facilities.forEach((f) => {
    if (ids.has(f.id) && f.namaFasilitas) {
      namesSet.add(f.namaFasilitas);
    }
  });
  return Array.from(namesSet);
}

export function getUserSelectableKarcisGroups(userObj = state.currentUser) {
  const facById = new Map(state.facilities.map((f) => [f.id, f]));
  const groupsMap = new Map();

  state.stocks.forEach((stk) => {
    const linkedFac = facById.get(stk.facilityId);
    const facId = linkedFac?.id || stk.facilityId || '';
    const namaFasilitas = (linkedFac?.namaFasilitas || stk.jenisFasilitas || '').trim();
    if (!namaFasilitas) return;
    if (!isFacilityAllowedForUser(userObj, facId, namaFasilitas)) return;

    const kodeHuruf = normalizeKodeSeri(stk.kodeHuruf || linkedFac?.kodeDefault || 'A');
    const key = `${normalizeFacilityName(namaFasilitas)}::${kodeHuruf}`;
    const tarif =
      stk.tarifSatuan !== undefined && stk.tarifSatuan !== null
        ? Number(stk.tarifSatuan) || 0
        : Number(linkedFac?.tarifSatuan) || 0;

    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        key,
        facilityId: facId,
        namaFasilitas,
        kodeHuruf,
        tarifSatuan: tarif,
        sisaStok: 0,
        totalAwal: 0
      });
    }
    const g = groupsMap.get(key);
    g.sisaStok += Math.max(0, Number(stk.sisaStok) || 0);
    g.totalAwal += Math.max(0, Number(stk.totalAwal) || 0);
    if (!g.facilityId && facId) g.facilityId = facId;
  });

  // Fasilitas yang telah ditentukan Admin namun belum memiliki stok di Stok Karcis ditampilkan sebagai HABIS / KOSONG
  const coveredNames = new Set(
    Array.from(groupsMap.values()).map((g) => normalizeFacilityName(g.namaFasilitas))
  );
  state.facilities.forEach((fac) => {
    if (!isFacilityAllowedForUser(userObj, fac.id, fac.namaFasilitas)) return;
    const norm = normalizeFacilityName(fac.namaFasilitas);
    if (coveredNames.has(norm)) return;
    const emptyKey = `${norm}::__EMPTY__`;
    groupsMap.set(emptyKey, {
      key: emptyKey,
      facilityId: fac.id,
      namaFasilitas: fac.namaFasilitas,
      kodeHuruf: '',
      tarifSatuan: Number(fac.tarifSatuan) || 0,
      sisaStok: 0,
      totalAwal: 0
    });
  });

  return Array.from(groupsMap.values()).sort((a, b) => {
    const nCmp = String(a.namaFasilitas).localeCompare(String(b.namaFasilitas), 'id');
    if (nCmp !== 0) return nCmp;
    return String(a.kodeHuruf).localeCompare(String(b.kodeHuruf), 'id');
  });
}

function parseReqKarcisOptionValue(rawVal) {
  const str = String(rawVal || '');
  if (!str) return null;
  const parts = str.split('::');
  if (parts.length < 2) return null;
  const facilityId = parts[0] || '';
  const kodeHuruf = normalizeKodeSeri(parts[1] || '');
  const namaFasilitas = parts.slice(2).join('::') || '';
  const groups = getUserSelectableKarcisGroups(state.currentUser);
  const found = groups.find(
    (g) =>
      g.kodeHuruf === kodeHuruf &&
      ((facilityId && g.facilityId === facilityId) ||
        normalizeFacilityName(g.namaFasilitas) === normalizeFacilityName(namaFasilitas))
  );
  return found || null;
}

function populateUserRequestKarcisSelect() {
  const sel = document.getElementById('req-facility');
  const infoEl = document.getElementById('req-karcis-stock-info');
  const assignedLabel = document.getElementById('portal-user-facilities-label');
  if (!sel) return;

  const assignedNames = getUserAssignedFacilitiesSummary(state.currentUser);
  if (assignedLabel) {
    assignedLabel.textContent =
      assignedNames.length > 0
        ? `Fasilitas Tugas: ${assignedNames.join(', ')}`
        : 'Fasilitas Tugas: Belum ditentukan oleh Admin';
  }

  const prevVal = sel.value;
  sel.innerHTML = '';

  if (state.currentUser && state.currentUser.role !== 'admin' && assignedNames.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '-- Belum ada fasilitas yang ditentukan Admin --';
    sel.appendChild(opt);
    if (infoEl) {
      infoEl.textContent = 'Akun Anda belum ditentukan fasilitas karcisnya oleh Admin.';
      infoEl.className = 'text-[11px] font-semibold text-amber-700 mt-1.5 leading-snug portal-safe-wrap';
    }
    updateUserRequestPreview();
    return;
  }

  const groups = getUserSelectableKarcisGroups(state.currentUser);
  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = groups.length > 0 ? '-- Pilih Karcis --' : '-- Karcis Habis / Kosong --';
  sel.appendChild(placeholderOpt);

  groups.forEach((g) => {
    const opt = document.createElement('option');
    const isEmpty = g.sisaStok <= 0 || !g.kodeHuruf;
    opt.value = isEmpty ? '' : `${g.facilityId}::${g.kodeHuruf}::${g.namaFasilitas}`;
    opt.disabled = isEmpty;
    if (isEmpty) {
      opt.textContent = g.kodeHuruf
        ? `${g.namaFasilitas} — Seri ${g.kodeHuruf} (HABIS / KOSONG)`
        : `${g.namaFasilitas} (HABIS / KOSONG)`;
    } else {
      opt.textContent = `${g.namaFasilitas} — Seri ${g.kodeHuruf} (Sisa Stok: ${formatNumber(g.sisaStok)} Lembar • ${formatRupiah(g.tarifSatuan)})`;
    }
    sel.appendChild(opt);
  });

  if (prevVal && Array.from(sel.options).some((o) => o.value === prevVal && !o.disabled)) {
    sel.value = prevVal;
  }

  if (infoEl) {
    const availableCount = groups.filter((g) => g.sisaStok > 0 && g.kodeHuruf).length;
    infoEl.textContent =
      availableCount > 0
        ? `Menampilkan karcis per seri beserta sisa stok sesuai fasilitas akun Anda.`
        : 'Stok karcis untuk fasilitas akun Anda saat ini HABIS / KOSONG.';
    infoEl.className =
      availableCount > 0
        ? 'text-[11px] font-medium text-slate-500 mt-1.5 leading-snug portal-safe-wrap'
        : 'text-[11px] font-semibold text-rose-600 mt-1.5 leading-snug portal-safe-wrap';
  }

  updateUserRequestPreview();
}

function getUniqueRegisteredFacilities() {
  const sorted = state.facilities
    .slice()
    .sort((a, b) => String(a.namaFasilitas || '').localeCompare(String(b.namaFasilitas || ''), 'id'));
  const unique = [];
  const seen = new Set();
  sorted.forEach((f) => {
    const k = normalizeFacilityName(f.namaFasilitas);
    if (!k || seen.has(k)) return;
    seen.add(k);
    unique.push(f);
  });
  return unique;
}

function populateFacilitySelects() {
  const uniqueFacilities = getUniqueRegisteredFacilities();

  const adminSelectConfigs = [
    ['dist-facility', 'Pilih fasilitas...'],
    ['stok-facility', '-- Pilih Fasilitas dari Fasilitas & Tarif --'],
    ['edit-stok-facility', '-- Pilih Fasilitas --']
  ];
  adminSelectConfigs.forEach(([selectId, emptyText]) => {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const prevVal = sel.value;
    sel.innerHTML = `<option value="">${emptyText}</option>`;
    uniqueFacilities.forEach((fac) => {
      const opt = document.createElement('option');
      opt.value = fac.id;
      opt.textContent = `${fac.namaFasilitas} (${formatRupiah(fac.tarifSatuan)})`;
      sel.appendChild(opt);
    });
    if (prevVal && uniqueFacilities.some((f) => f.id === prevVal)) {
      sel.value = prevVal;
    }
  });

  populateUserRequestKarcisSelect();

  const filterSelectIds = ['filter-dist-facility', 'filter-stok-facility', 'rep-facility'];
  filterSelectIds.forEach((selectId) => {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const prevVal = sel.value || 'ALL';
    sel.innerHTML = '<option value="ALL">Semua Fasilitas</option>';
    uniqueFacilities.forEach((fac) => {
      const opt = document.createElement('option');
      opt.value = fac.id;
      opt.textContent = fac.namaFasilitas;
      sel.appendChild(opt);
    });
    if (prevVal === 'ALL' || uniqueFacilities.some((f) => f.id === prevVal)) {
      sel.value = prevVal;
    }
  });

  populateDistStockSelect();
}

function populatePetugasDatalist() {
  const dl = document.getElementById('datalist-petugas');
  if (!dl) return;

  const approvedOfficers = state.users
    .filter((u) => u.status === 'approved' && u.role !== 'admin')
    .slice()
    .sort((a, b) => String(a.nama || '').localeCompare(String(b.nama || ''), 'id'));

  dl.innerHTML = '';
  approvedOfficers.forEach((u) => {
    const opt = document.createElement('option');
    opt.value = u.unitTugas ? `${u.nama} (${u.unitTugas})` : u.nama;
    dl.appendChild(opt);
  });
}

function renderAllViews() {
  updateYearLabels();
  populateFacilitySelects();

  if (state.currentUser?.role === 'admin') {
    populatePetugasDatalist();
    renderDashboardAlerts();
    renderDashboardKPIs();
    updateCharts();
    renderAuditLogsUI();
    renderAdminRequestsQueue();
    renderDistribusiLivePreview();
    renderDistribusiTable();
    renderStokSummaryAndPreview();
    renderStokTable();
    renderFacilitiesTable();
    renderUsersView();
    renderReportView();
  } else {
    renderUserPortalView();
  }
}

/**
 * Menampilkan Alert Cepat di Dashboard Admin jika ada Pendaftaran Akun User atau Permintaan Karcis yang Menunggu
 */
function updateTopbarNotificationBadge() {
  const pendingReqs = state.requests.filter((r) => r.statusPermintaan === 'Menunggu');
  const count = pendingReqs.length;
  const topbarBadge = document.getElementById('topbar-lowstock-badge');
  const topbarBtn = document.getElementById('btn-topbar-lowstock');

  if (topbarBadge) {
    if (count > 0) {
      topbarBadge.textContent = String(count);
      topbarBadge.classList.remove('hidden');
    } else {
      topbarBadge.classList.add('hidden');
    }
  }
  if (topbarBtn) {
    topbarBtn.classList.toggle('border-rose-300', count > 0);
    topbarBtn.classList.toggle('bg-rose-50/70', count > 0);
    topbarBtn.classList.toggle('text-rose-700', count > 0);
    topbarBtn.classList.toggle('border-slate-200', count === 0);
    topbarBtn.classList.toggle('text-slate-600', count === 0);
  }
}

function openNotificationsModal() {
  if (!requireAdmin('membuka pemberitahuan admin')) return;
  renderAdminRequestsQueue();
  document.getElementById('modal-notifications')?.classList.remove('hidden');
}

function renderDashboardAlerts() {
  const pendingUsersCount = state.users.filter((u) => u.status === 'pending' && u.role !== 'admin').length;
  const pendingTicketCount = state.requests.filter(
    (r) => r.statusPermintaan === 'Menunggu' && !isReturPengajuan(r)
  ).length;
  const pendingReturCount = state.requests.filter(
    (r) => r.statusPermintaan === 'Menunggu' && isReturPengajuan(r)
  ).length;
  const totalPendingReqs = pendingTicketCount + pendingReturCount;

  // Update Sidebar & Topbar Badges
  const userBadge = document.getElementById('nav-badge-pending-users');
  if (userBadge) {
    if (pendingUsersCount > 0) {
      userBadge.textContent = String(pendingUsersCount);
      userBadge.classList.remove('hidden');
    } else {
      userBadge.classList.add('hidden');
    }
  }

  updateTopbarNotificationBadge();

  const alertsContainer = document.getElementById('admin-action-alerts');
  if (!alertsContainer) return;

  if (pendingUsersCount === 0 && totalPendingReqs === 0) {
    alertsContainer.classList.add('hidden');
    alertsContainer.innerHTML = '';
    return;
  }

  alertsContainer.classList.remove('hidden');
  const cards = [];

  if (pendingUsersCount > 0) {
    cards.push(`
      <div class="rounded-2xl bg-amber-50 border border-amber-200 p-4 flex items-center justify-between gap-4">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center shrink-0 font-bold">
            ${pendingUsersCount}
          </div>
          <h4 class="text-xs sm:text-sm font-semibold text-amber-950">${pendingUsersCount} Akun Petugas Menunggu Persetujuan</h4>
        </div>
        <button type="button" data-jump-nav="users" class="shrink-0 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition">
          Cek Akun &rarr;
        </button>
      </div>
    `);
  }

  if (totalPendingReqs > 0) {
    const subParts = [];
    if (pendingTicketCount > 0) subParts.push(`${pendingTicketCount} ajuan karcis baru`);
    if (pendingReturCount > 0) subParts.push(`${pendingReturCount} ajuan setoran & sisa`);
    cards.push(`
      <div class="rounded-2xl bg-blue-50 border border-blue-200 p-4 flex items-center justify-between gap-4">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-blue-700 text-white flex items-center justify-center shrink-0 font-bold">
            ${totalPendingReqs}
          </div>
          <div>
            <h4 class="text-xs sm:text-sm font-semibold text-blue-950">${totalPendingReqs} Pemberitahuan Ajuan Petugas Menunggu</h4>
            <p class="text-[11px] text-blue-800/80">${escapeHtml(subParts.join(' • '))}</p>
          </div>
        </div>
        <button type="button" data-open-notifications="true" class="shrink-0 px-3.5 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold transition">
          Buka Notifikasi &rarr;
        </button>
      </div>
    `);
  }

  alertsContainer.innerHTML = cards.join('');
}

function renderDashboardKPIs() {
  // 1. Total Stok Gudang
  const totalSisaStok = state.stocks.reduce((sum, s) => sum + (Number(s.sisaStok) || 0), 0);
  const stokBdl = toBendelLembar(totalSisaStok);
  const kpiStokUtama = document.getElementById('kpi-stok-utama');
  const kpiStokSub = document.getElementById('kpi-stok-sub');
  if (kpiStokUtama) kpiStokUtama.textContent = stokBdl.shortFormatted;
  if (kpiStokSub) kpiStokSub.textContent = `${formatNumber(totalSisaStok)} Lembar tersedia`;

  // 2. Total Karcis Terpakai & Dikembalikan (hanya dihitung dari karcis yang sudah disetorkan)
  let totalTerjual = 0;
  let totalRetur = 0;
  let totalLunas = 0;
  let totalBelum = 0;

  state.distributions.forEach((d) => {
    if (d.statusSetoran === 'Lunas Setor') {
      totalTerjual += Number(d.jumlahTerjual) || 0;
      totalRetur += Number(d.jumlahRetur) || 0;
      totalLunas += Number(d.totalNominal) || 0;
    } else {
      const heldQty = Math.max(0, (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0));
      totalBelum += heldQty * (Number(d.tarifSatuan) || 0);
    }
  });

  const terjualBdl = toBendelLembar(totalTerjual);
  const kpiTerjualUtama = document.getElementById('kpi-terjual-utama');
  const kpiTerjualSub = document.getElementById('kpi-terjual-sub');
  if (kpiTerjualUtama) kpiTerjualUtama.textContent = `${formatNumber(totalTerjual)} Lembar`;
  if (kpiTerjualSub) {
    kpiTerjualSub.textContent = `${terjualBdl.shortFormatted} • Retur: ${formatNumber(totalRetur)} Lbr`;
  }

  // 3. Realisasi Pendapatan Retribusi (hanya total nilai yang sudah disetorkan oleh User)
  const kpiPendapatanUtama = document.getElementById('kpi-pendapatan-utama');
  const kpiPendapatanLunas = document.getElementById('kpi-pendapatan-lunas');
  const kpiPendapatanBelum = document.getElementById('kpi-pendapatan-belum');
  if (kpiPendapatanUtama) kpiPendapatanUtama.textContent = formatRupiah(totalLunas);
  if (kpiPendapatanLunas) kpiPendapatanLunas.textContent = formatRupiah(totalLunas);
  if (kpiPendapatanBelum) kpiPendapatanBelum.textContent = formatRupiah(totalBelum);

  // Badge notifikasi pada menu Stok Karcis jika ada stok terdaftar < 2 bendel (< 200 lembar)
  const lowCount = getRegisteredStockSummaries().filter((item) => item.isLow).length;
  const navLowBadge = document.getElementById('nav-badge-lowstock');
  if (navLowBadge) {
    if (lowCount > 0) {
      navLowBadge.textContent = String(lowCount);
      navLowBadge.classList.remove('hidden');
    } else {
      navLowBadge.classList.add('hidden');
    }
  }
  updateTopbarNotificationBadge();
}

/* ==========================================================================
   9. GRAFIK ANALITIK (CHART.JS) & LOG AUDIT
   ========================================================================== */

function updateCharts() {
  if (typeof window.Chart === 'undefined') return;
  if (state.currentUser?.role !== 'admin') return;

  const monthlyLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const monthlyLembar = new Array(12).fill(0);
  const monthlyNominal = new Array(12).fill(0);

  state.distributions.forEach((d) => {
    if (d.statusSetoran !== 'Lunas Setor' || !d.tanggal) return;
    const parts = String(d.tanggal).split('-');
    if (parts.length >= 2) {
      const mIdx = parseInt(parts[1], 10) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        monthlyLembar[mIdx] += Number(d.jumlahTerjual) || 0;
        monthlyNominal[mIdx] += Number(d.totalNominal) || 0;
      }
    }
  });

  const trendCanvas = document.getElementById('chart-monthly-trend');
  if (trendCanvas) {
    if (state.charts.monthlyTrend) {
      state.charts.monthlyTrend.data.datasets[0].data = monthlyLembar;
      state.charts.monthlyTrend.data.datasets[1].data = monthlyNominal;
      state.charts.monthlyTrend.update();
    } else {
      state.charts.monthlyTrend = new window.Chart(trendCanvas, {
        type: 'bar',
        data: {
          labels: monthlyLabels,
          datasets: [
            {
              type: 'bar',
              label: 'Karcis Terjual (Lembar)',
              data: monthlyLembar,
              backgroundColor: 'rgba(29, 78, 216, 0.82)',
              borderRadius: 6,
              yAxisID: 'yLembar',
              order: 2
            },
            {
              type: 'line',
              label: 'Pendapatan Retribusi (Rp)',
              data: monthlyNominal,
              borderColor: '#059669',
              backgroundColor: 'rgba(5, 150, 105, 0.15)',
              borderWidth: 2.5,
              tension: 0.35,
              pointRadius: 3.5,
              fill: true,
              yAxisID: 'yRupiah',
              order: 1
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: false }
          },
          scales: {
            yLembar: {
              type: 'linear',
              position: 'left',
              beginAtZero: true,
              ticks: { font: { size: 11 } },
              grid: { color: 'rgba(226, 232, 240, 0.7)' }
            },
            yRupiah: {
              type: 'linear',
              position: 'right',
              beginAtZero: true,
              ticks: {
                font: { size: 11 },
                callback: (val) => 'Rp ' + formatNumber(val)
              },
              grid: { drawOnChartArea: false }
            }
          }
        }
      });
    }
  }

  // Grafik 2: Komposisi per Jenis Fasilitas
  const facStatsMap = new Map();
  state.facilities.forEach((f) => {
    facStatsMap.set(f.id, {
      nama: f.namaFasilitas,
      lembar: 0,
      nominal: 0
    });
  });

  state.distributions.forEach((d) => {
    if (d.statusSetoran !== 'Lunas Setor') return;
    const item = facStatsMap.get(d.facilityId) || {
      nama: d.jenisFasilitas || 'Lainnya',
      lembar: 0,
      nominal: 0
    };
    item.lembar += Number(d.jumlahTerjual) || 0;
    item.nominal += Number(d.totalNominal) || 0;
    facStatsMap.set(d.facilityId || d.jenisFasilitas, item);
  });

  const facStats = Array.from(facStatsMap.values()).sort((a, b) => b.nominal - a.nominal);
  const compLabels = facStats.map((f) => f.nama);
  const compData =
    state.compositionChartMode === 'doughnut'
      ? facStats.map((f) => f.nominal)
      : facStats.map((f) => f.lembar);

  const palette = ['#1d4ed8', '#059669', '#0284c7', '#7c3aed', '#d97706', '#e11d48', '#475569', '#0d9488'];

  const compCanvas = document.getElementById('chart-facility-composition');
  if (compCanvas) {
    if (state.charts.facilityComposition) {
      state.charts.facilityComposition.destroy();
      state.charts.facilityComposition = null;
    }
    state.charts.facilityComposition = new window.Chart(compCanvas, {
      type: state.compositionChartMode === 'doughnut' ? 'doughnut' : 'bar',
      data: {
        labels: compLabels,
        datasets: [
          {
            label: state.compositionChartMode === 'doughnut' ? 'Pendapatan (Rp)' : 'Terjual (Lembar)',
            data: compData,
            backgroundColor: palette.slice(0, Math.max(compLabels.length, 1)),
            borderWidth: 1,
            borderRadius: state.compositionChartMode === 'bar' ? 6 : 0
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: state.compositionChartMode === 'doughnut',
            position: 'bottom',
            labels: { boxWidth: 10, font: { size: 10 } }
          }
        }
      }
    });
  }

  // Breakdown list di bawah grafik komposisi
  const breakdownEl = document.getElementById('facility-breakdown-list');
  if (breakdownEl) {
    const grandNominal = facStats.reduce((s, x) => s + x.nominal, 0) || 1;
    breakdownEl.innerHTML = facStats
      .map((item, idx) => {
        const pct = item.nominal > 0 ? Math.round((item.nominal / grandNominal) * 100) : 0;
        const dotColor = palette[idx % palette.length];
        return `
          <div class="flex items-center justify-between py-1">
            <div class="flex items-center gap-2 min-w-0">
              <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${dotColor}"></span>
              <span class="font-medium text-slate-700 truncate">${escapeHtml(item.nama)}</span>
            </div>
            <div class="text-right shrink-0 tabular-nums">
              <span class="font-bold text-slate-900">${formatRupiah(item.nominal)}</span>
              <span class="text-slate-400 ml-1">(${formatNumber(item.lembar)} lbr • ${pct}%)</span>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

const ACTION_LABELS = {
  TAMBAH_STOK: 'Stok Masuk',
  EDIT_STOK: 'Edit Stok',
  HAPUS_STOK: 'Hapus Stok',
  DISTRIBUSI_KARCIS: 'Karcis Keluar',
  HAPUS_DISTRIBUSI: 'Hapus Pengeluaran',
  RETUR_REKONSILIASI: 'Retur / Setor',
  AJUAN_SETORAN_KARCIS: 'Ajuan Setoran Karcis',
  SETUJUI_SETORAN_KARCIS: 'Setoran Disetujui',
  AJUAN_RETUR_KARCIS: 'Ajuan Pengembalian',
  SETUJUI_RETUR_KARCIS: 'Pengembalian Disetujui',
  TOLAK_RETUR_KARCIS: 'Pengembalian Ditolak',
  PENGAJUAN_KARCIS: 'Permintaan Karcis',
  SETUJUI_PERMINTAAN: 'Permintaan Disetujui',
  TOLAK_PERMINTAAN: 'Permintaan Ditolak',
  TAMBAH_FASILITAS: 'Tambah Fasilitas',
  EDIT_FASILITAS: 'Edit Fasilitas',
  TOGGLE_FASILITAS: 'Status Fasilitas',
  HAPUS_FASILITAS: 'Hapus Fasilitas',
  DAFTAR_AKUN: 'Daftar Akun',
  PENDAFTARAN_AKUN: 'Daftar Akun',
  APPROVE_USER: 'Akun Disetujui',
  REJECT_USER: 'Akun Ditolak',
  DELETE_USER: 'Hapus Akun',
  SIMPAN_TTD: 'Pengaturan Cetak',
  AUTO_SEED_FASILITAS: 'Data Awal'
};

function formatActionLabel(aksi) {
  const key = String(aksi || '').trim();
  if (ACTION_LABELS[key]) return ACTION_LABELS[key];
  return key
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function isSyntheticPetugasEmail(email) {
  return String(email || '').trim().toLowerCase().endsWith('@petugas.sikarcis.id');
}

function formatActorLabel(userEmail) {
  const email = String(userEmail || '').trim();
  if (!email) return '';
  if (isSyntheticPetugasEmail(email)) {
    const matched = state.users.find(
      (u) => String(u.email || '').toLowerCase() === email.toLowerCase()
    );
    if (matched?.nama) return matched.nama;
    const localPart = email.split('@')[0] || 'Petugas';
    return localPart
      .split('.')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }
  return email;
}

function getFilteredAuditLogs() {
  const targetMonth = state.filters.logsMonth || 'ALL';
  const isMonthly = targetMonth !== 'ALL';
  const periodLogs = isMonthly
    ? state.logs.filter((l) => getLogMonth2Digit(l) === targetMonth)
    : state.logs;

  const q = String(state.filters.logsSearch || '').trim().toLowerCase();
  const filtered = periodLogs.filter((l) => {
    if (!q) return true;
    const friendly = formatActionLabel(l.aksi).toLowerCase();
    const actor = formatActorLabel(l.userEmail).toLowerCase();
    return (
      String(l.aksi || '').toLowerCase().includes(q) ||
      friendly.includes(q) ||
      actor.includes(q) ||
      String(l.detail || '').toLowerCase().includes(q) ||
      String(l.userEmail || '').toLowerCase().includes(q)
    );
  });

  return { targetMonth, isMonthly, periodLogs, filtered };
}

function renderTrashIconButton(logId, compact = false) {
  const sizeCls = compact ? 'w-3.5 h-3.5' : 'w-4 h-4';
  const padCls = compact ? 'p-1' : 'p-1.5';
  return `<button
    type="button"
    data-delete-log="${escapeHtml(logId)}"
    aria-label="Hapus riwayat ini"
    title="Hapus catatan ini"
    class="${padCls} rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors shrink-0"
  >
    <svg class="${sizeCls}" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
      <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
    </svg>
  </button>`;
}

function updateLogsSelectionUI(filteredCountArg = null) {
  if (!(state.selectedLogIds instanceof Set)) {
    state.selectedLogIds = new Set();
  }
  const count = state.selectedLogIds.size;
  const countEl = document.getElementById('logs-selected-count');
  const delBtn = document.getElementById('btn-delete-selected-logs');
  const clearBtn = document.getElementById('btn-clear-log-selection');
  const delAllBtn = document.getElementById('btn-delete-all-logs');

  if (countEl) countEl.textContent = String(count);
  if (delBtn) {
    delBtn.disabled = count === 0;
    delBtn.textContent = `Hapus Terpilih (${count})`;
  }
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', count === 0);
  }
  if (delAllBtn) {
    const availableCount =
      typeof filteredCountArg === 'number' ? filteredCountArg : getFilteredAuditLogs().filtered.length;
    delAllBtn.disabled = availableCount === 0;
  }
}

async function handleDeleteLogs(rawIds, { deleteAll = false } = {}) {
  if (!requireAdmin('menghapus riwayat aktivitas')) return;

  const targetList = Array.isArray(rawIds) ? rawIds : [rawIds];
  const existingSet = new Set(state.logs.map((l) => l.id));
  const uniqueIds = Array.from(new Set(targetList.filter((id) => id && existingSet.has(id))));
  if (uniqueIds.length === 0) return;

  const isSingle = uniqueIds.length === 1 && !deleteAll;
  const sampleLog = isSingle ? state.logs.find((l) => l.id === uniqueIds[0]) : null;
  const confirmed = await showConfirmModal({
    title: deleteAll
      ? 'Hapus Semua Riwayat Aktivitas?'
      : isSingle
      ? 'Hapus Riwayat Aktivitas?'
      : `Hapus ${uniqueIds.length} Riwayat Aktivitas?`,
    message: deleteAll
      ? `Seluruh (${uniqueIds.length}) catatan riwayat aktivitas yang tampil akan dihapus permanen dari sistem.`
      : isSingle
      ? `Catatan "${sampleLog?.detail || formatActionLabel(sampleLog?.aksi)}" akan dihapus permanen dari riwayat.`
      : `${uniqueIds.length} catatan riwayat aktivitas yang dipilih akan dihapus permanen dari sistem.`,
    confirmText: deleteAll
      ? `Ya, Hapus Semua (${uniqueIds.length})`
      : isSingle
      ? 'Ya, Hapus Catatan'
      : `Ya, Hapus (${uniqueIds.length})`,
    variant: 'danger'
  });
  if (!confirmed) return;

  try {
    if (state.mode === 'cloud') {
      const CHUNK_SIZE = 450;
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);
        chunk.forEach((logId) => {
          batch.delete(doc(db, COL_LOGS, logId));
        });
        await batch.commit();
      }
      const deletedSet = new Set(uniqueIds);
      state.logs = state.logs.filter((l) => !deletedSet.has(l.id));
      writeLocalArray(LS_LOGS_KEY, state.logs);
      state.sync.fingerprints.logs = buildCollectionFingerprint(state.logs);
    } else {
      const deletedSet = new Set(uniqueIds);
      const remaining = readLocalArray(LS_LOGS_KEY).filter((l) => !deletedSet.has(l.id));
      writeLocalArray(LS_LOGS_KEY, remaining);
      refreshLocalState();
    }

    uniqueIds.forEach((id) => state.selectedLogIds.delete(id));
    renderAuditLogsUI();
    notifyCrossTabSync('logs');
    showToast(
      'info',
      'Riwayat Aktivitas Dihapus',
      deleteAll
        ? `Seluruh ${uniqueIds.length} catatan riwayat aktivitas berhasil dihapus.`
        : isSingle
        ? '1 catatan riwayat aktivitas telah dihapus.'
        : `${uniqueIds.length} catatan riwayat aktivitas terpilih telah dihapus.`
    );
  } catch (err) {
    safeDebugWarn('handleDeleteLogs', err);
    showToast('error', 'Gagal Menghapus Riwayat', getSafeErrorMessage(err, 'Terjadi kesalahan saat menghapus riwayat.'));
  }
}

function renderAuditLogsUI() {
  pruneSelectedLogIds();

  const { targetMonth, isMonthly, periodLogs, filtered } = getFilteredAuditLogs();

  const sidebarCount = document.getElementById('sidebar-logs-count');
  if (sidebarCount) sidebarCount.textContent = formatNumber(periodLogs.length);

  const periodLabel = document.getElementById('logs-period-label');
  if (periodLabel) {
    periodLabel.textContent = isMonthly
      ? `Bulan ${getMonthNameId(targetMonth)} ${state.tahun} (${formatNumber(periodLogs.length)} riwayat)`
      : `TA ${state.tahun} (${formatNumber(periodLogs.length)} riwayat)`;
  }

  const monthSelect = document.getElementById('filter-logs-month');
  if (monthSelect) {
    monthSelect.value = targetMonth;
  }

  const dashList = document.getElementById('dashboard-logs-list');
  if (dashList) {
    const recent = periodLogs.slice(0, 6);
    if (recent.length === 0) {
      dashList.innerHTML = `<p class="py-6 text-center text-slate-400">Belum ada catatan aktivitas pada ${
        isMonthly ? `Bulan ${escapeHtml(getMonthNameId(targetMonth))} ${escapeHtml(state.tahun)}` : `TA ${escapeHtml(state.tahun)}`
      }.</p>`;
    } else {
      dashList.innerHTML = recent
        .map(
          (log) => `
          <div class="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
            <div class="flex items-start sm:items-center gap-2.5 min-w-0">
              <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200 shrink-0">${escapeHtml(formatActionLabel(log.aksi))}</span>
              <span class="text-slate-700 truncate">${escapeHtml(log.detail)}</span>
            </div>
            <div class="flex items-center justify-between sm:justify-end gap-2 shrink-0">
              <span class="text-[11px] text-slate-400 font-mono-seri">
                ${escapeHtml(formatActorLabel(log.userEmail))} • ${formatTimestamp(log.waktu)}
              </span>
              ${renderTrashIconButton(log.id, true)}
            </div>
          </div>
        `
        )
        .join('');
    }
  }

  const modalBody = document.getElementById('modal-logs-body');
  if (modalBody) {
    if (filtered.length === 0) {
      modalBody.innerHTML = `<p class="py-8 text-center text-slate-400">${
        isMonthly
          ? `Tidak ada riwayat pada Bulan ${escapeHtml(getMonthNameId(targetMonth))} ${escapeHtml(state.tahun)}. Pilih bulan lain atau "Pilih Bulan" untuk melihat semua.`
          : 'Tidak ada catatan aktivitas yang cocok.'
      }</p>`;
    } else {
      modalBody.innerHTML = filtered
        .map((log) => {
          const isChecked = state.selectedLogIds.has(log.id);
          return `
          <div class="py-3 flex items-start gap-3 ${isChecked ? 'bg-rose-50/40 -mx-1 px-1 rounded-lg' : ''}">
            <input
              type="checkbox"
              data-log-checkbox="${escapeHtml(log.id)}"
              ${isChecked ? 'checked' : ''}
              aria-label="Pilih riwayat ${escapeHtml(formatActionLabel(log.aksi))}"
              class="mt-1 h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer shrink-0"
            />
            <div class="flex-1 min-w-0 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div class="space-y-0.5 min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200">${escapeHtml(formatActionLabel(log.aksi))}</span>
                  <span class="text-[11px] text-slate-500">${escapeHtml(formatActorLabel(log.userEmail))}</span>
                </div>
                <p class="text-slate-800 font-medium break-words">${escapeHtml(log.detail)}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="text-[11px] font-mono-seri text-slate-400">${formatTimestamp(log.waktu)}</span>
                ${renderTrashIconButton(log.id, false)}
              </div>
            </div>
          </div>
        `;
        })
        .join('');
    }
  }

  updateLogsSelectionUI(filtered.length);
}

/* ==========================================================================
   10. VIEW 5: KELOLA AKUN USER & PERSETUJUAN PENDAFTARAN (OLEH ADMIN)
   ========================================================================== */

function renderUsersView() {
  const tbody = document.getElementById('users-table-body');
  const mobileCards = document.getElementById('users-mobile-cards');
  const sumPending = document.getElementById('users-summary-pending');
  const sumApproved = document.getElementById('users-summary-approved');

  const pendingCount = state.users.filter((u) => u.status === 'pending').length;
  const approvedCount = state.users.filter((u) => u.status === 'approved').length;

  if (sumPending) sumPending.textContent = `${pendingCount} Menunggu`;
  if (sumApproved) sumApproved.textContent = `${approvedCount} Aktif`;

  if (!tbody || !mobileCards) return;

  const q = state.filters.users.search.trim().toLowerCase();
  const statusFilter = state.filters.users.status;

  const filtered = state.users.filter((u) => {
    if (statusFilter !== 'ALL' && u.status !== statusFilter) return false;
    if (!q) return true;
    const displayEmail = isSyntheticPetugasEmail(u.email) ? '' : String(u.email || '').toLowerCase();
    return (
      String(u.nama || '').toLowerCase().includes(q) ||
      String(u.unitTugas || '').toLowerCase().includes(q) ||
      displayEmail.includes(q)
    );
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" class="py-10 text-center text-slate-400">Belum ada data akun petugas yang cocok.</td>
      </tr>
    `;
    mobileCards.innerHTML = `<div class="py-8 text-center text-slate-400 text-xs">Belum ada data akun petugas.</div>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((u) => {
      const uid = u.uid || u.id;
      const isPrimaryAdmin = isAdminEmail(u.email) || u.role === 'admin';
      const showSubEmail = !isSyntheticPetugasEmail(u.email);
      const roleBadge =
        u.role === 'admin'
          ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-blue-100 text-blue-800 border border-blue-200">Admin</span>'
          : '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200">Petugas</span>';

      let statusBadge = '';
      if (u.status === 'approved') {
        statusBadge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">Aktif</span>';
      } else if (u.status === 'rejected') {
        statusBadge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">Ditolak</span>';
      } else {
        statusBadge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">Menunggu</span>';
      }

      const deleteBtnHtml = `
        <button type="button" data-user-delete="${escapeHtml(uid)}" title="Hapus Akun" class="p-1.5 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition">
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
          </svg>
        </button>
      `;

      let actionButtons = '';
      const assignedNames = getUserAssignedFacilitiesSummary(u);
      const assignedHtml = isPrimaryAdmin
        ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-blue-100 text-blue-800 border border-blue-200">Semua Fasilitas (Admin)</span>'
        : assignedNames.length > 0
        ? `<div class="flex flex-wrap gap-1">${assignedNames
            .map(
              (nm) =>
                `<span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-50 text-blue-800 border border-blue-200">${escapeHtml(nm)}</span>`
            )
            .join('')}</div>`
        : '<span class="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">Belum Ditentukan</span>';

      if (isPrimaryAdmin) {
        actionButtons = '<span class="text-[11px] text-slate-400 font-medium">Admin Utama</span>';
      } else if (u.status === 'pending') {
        actionButtons = `
          <div class="inline-flex items-center justify-end gap-1.5">
            <button type="button" data-user-approve="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-2xs transition">
              Setujui &amp; Pilih Fasilitas
            </button>
            <button type="button" data-user-reject="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold transition">
              Tolak
            </button>
            ${deleteBtnHtml}
          </div>
        `;
      } else if (u.status === 'approved') {
        actionButtons = `
          <div class="inline-flex items-center justify-end gap-1.5">
            <button type="button" data-user-facilities="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-semibold transition">
              Atur Fasilitas
            </button>
            <button type="button" data-user-reject="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-medium transition">
              Nonaktifkan
            </button>
            ${deleteBtnHtml}
          </div>
        `;
      } else {
        actionButtons = `
          <div class="inline-flex items-center justify-end gap-1.5">
            <button type="button" data-user-approve="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-medium transition">
              Aktifkan &amp; Fasilitas
            </button>
            ${deleteBtnHtml}
          </div>
        `;
      }

      return `
        <tr class="hover:bg-slate-50/80 transition">
          <td class="py-3 px-4">
            <p class="font-semibold text-slate-900">${escapeHtml(u.nama || 'Tanpa Nama')}</p>
            ${showSubEmail ? `<p class="text-[11px] text-slate-500">${escapeHtml(u.email)}</p>` : ''}
          </td>
          <td class="py-3 px-4 font-medium text-slate-700">${escapeHtml(u.unitTugas || '-')}</td>
          <td class="py-3 px-4">${assignedHtml}</td>
          <td class="py-3 px-4 text-center">${statusBadge}</td>
          <td class="py-3 px-4 text-xs text-slate-500">${formatTimestamp(u.createdAt)}</td>
          <td class="py-3 px-4 text-right">${actionButtons}</td>
        </tr>
      `;
    })
    .join('');

  mobileCards.innerHTML = filtered
    .map((u) => {
      const uid = u.uid || u.id;
      const isPrimaryAdmin = isAdminEmail(u.email) || u.role === 'admin';
      const assignedNames = getUserAssignedFacilitiesSummary(u);
      const statusLabel =
        u.status === 'approved' ? 'Aktif' : u.status === 'rejected' ? 'Ditolak' : 'Menunggu';
      return `
        <div class="rounded-xl border border-slate-200 p-4 space-y-2.5 bg-white">
          <div class="flex items-start justify-between gap-2">
            <div>
              <p class="font-semibold text-slate-900 text-sm">${escapeHtml(u.nama)}</p>
              <p class="text-xs text-slate-500">${escapeHtml(u.unitTugas || '-')}</p>
            </div>
            <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
              u.status === 'approved'
                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                : u.status === 'rejected'
                ? 'bg-rose-50 text-rose-700 border border-rose-200'
                : 'bg-amber-100 text-amber-800 border border-amber-200'
            }">${statusLabel}</span>
          </div>
          ${
            !isPrimaryAdmin
              ? `<p class="text-xs text-slate-600">Fasilitas: <strong class="text-slate-900">${
                  assignedNames.length > 0 ? escapeHtml(assignedNames.join(', ')) : 'Belum ditentukan'
                }</strong></p>
                <div class="pt-2 border-t border-slate-100 flex flex-wrap gap-2 justify-end">
                  ${
                    u.status === 'approved'
                      ? `<button type="button" data-user-facilities="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 text-xs font-semibold">Atur Fasilitas</button>`
                      : `<button type="button" data-user-approve="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold">Setujui &amp; Fasilitas</button>`
                  }
                  ${
                    u.status !== 'rejected'
                      ? `<button type="button" data-user-reject="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-semibold">Tolak / Nonaktifkan</button>`
                      : ''
                  }
                  <button type="button" data-user-delete="${escapeHtml(uid)}" class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-rose-50 text-rose-700 border border-slate-200 text-xs font-semibold">Hapus</button>
                </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

function renderFacilityCheckboxesHtml(containerEl, selectedIds = [], selectedNames = [], inputName = 'user-fac-check') {
  if (!containerEl) return;
  const uniqueFacilities = getUniqueRegisteredFacilities();
  if (uniqueFacilities.length === 0) {
    containerEl.innerHTML = `
      <div class="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
        Belum ada fasilitas di menu <strong>Fasilitas &amp; Tarif</strong>. Silakan tambahkan fasilitas terlebih dahulu.
      </div>
    `;
    return;
  }

  const selIdSet = new Set(selectedIds);
  const selNameSet = new Set(selectedNames.map((n) => normalizeFacilityName(n)));

  containerEl.innerHTML = uniqueFacilities
    .map((fac) => {
      const checked =
        selIdSet.has(fac.id) || selNameSet.has(normalizeFacilityName(fac.namaFasilitas));
      return `
        <label class="flex items-center justify-between gap-3 p-3 rounded-xl border border-slate-200 bg-white hover:bg-blue-50/40 cursor-pointer transition">
          <div class="flex items-center gap-2.5 min-w-0">
            <input
              type="checkbox"
              name="${escapeHtml(inputName)}"
              value="${escapeHtml(fac.id)}"
              data-fac-name="${escapeHtml(fac.namaFasilitas)}"
              ${checked ? 'checked' : ''}
              class="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600 shrink-0"
            />
            <span class="text-xs sm:text-sm font-semibold text-slate-900 truncate">${escapeHtml(fac.namaFasilitas)}</span>
          </div>
          <span class="text-xs font-mono-seri font-semibold text-slate-600 shrink-0">${formatRupiah(fac.tarifSatuan)}</span>
        </label>
      `;
    })
    .join('');
}

function openUserFacilitiesModal(uid, isApproveAction = false) {
  if (!requireAdmin('menentukan fasilitas akun petugas')) return;
  const userObj = state.users.find((u) => (u.uid || u.id) === uid);
  if (!userObj) return;

  const modal = document.getElementById('modal-user-facilities');
  const titleEl = document.getElementById('modal-user-fac-title');
  const subEl = document.getElementById('modal-user-fac-subtitle');
  const uidInp = document.getElementById('user-fac-uid');
  const modeInp = document.getElementById('user-fac-approve-mode');
  const listEl = document.getElementById('user-fac-checkboxes');
  const submitBtn = document.getElementById('btn-submit-user-fac');

  if (!modal || !uidInp || !modeInp || !listEl) return;

  uidInp.value = uid;
  modeInp.value = isApproveAction ? 'true' : 'false';
  if (titleEl) {
    titleEl.textContent = isApproveAction
      ? `Setujui & Tentukan Fasilitas: ${userObj.nama}`
      : `Atur Fasilitas Tugas: ${userObj.nama}`;
  }
  if (subEl) {
    subEl.textContent = `Unit Tugas: ${userObj.unitTugas || '-'} • Pilih fasilitas karcis yang boleh diajukan`;
  }
  if (submitBtn) {
    submitBtn.textContent = isApproveAction ? 'Simpan & Aktifkan Akun' : 'Simpan Fasilitas';
  }

  renderFacilityCheckboxesHtml(
    listEl,
    Array.isArray(userObj.allowedFacilityIds) ? userObj.allowedFacilityIds : [],
    Array.isArray(userObj.allowedFacilityNames) ? userObj.allowedFacilityNames : [],
    'user-fac-check'
  );

  modal.classList.remove('hidden');
}

async function handleUserFacilitiesSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('menyimpan fasilitas akun petugas')) return;

  const uid = (document.getElementById('user-fac-uid')?.value || '').trim();
  const isApprove = document.getElementById('user-fac-approve-mode')?.value === 'true';
  const userObj = state.users.find((u) => (u.uid || u.id) === uid);
  if (!userObj) return;

  const checkedInputs = Array.from(
    document.querySelectorAll('#user-fac-checkboxes input[name="user-fac-check"]:checked')
  );
  if (checkedInputs.length === 0) {
    showToast('warning', 'Fasilitas Belum Dipilih', 'Pilih minimal satu fasilitas untuk akun petugas ini.');
    return;
  }

  const allowedFacilityIds = checkedInputs.map((el) => el.value);
  const allowedFacilityNames = checkedInputs.map((el) => el.getAttribute('data-fac-name') || '').filter(Boolean);

  try {
    const updatePayload = {
      allowedFacilityIds,
      allowedFacilityNames,
      ...(isApprove ? { status: 'approved', verifiedBy: state.currentUser.email } : {})
    };

    if (state.mode === 'cloud') {
      await updateDoc(doc(db, COL_USERS, uid), {
        ...updatePayload,
        password: deleteField(),
        updatedAt: serverTimestamp(),
        ...(isApprove ? { verifiedAt: serverTimestamp() } : {})
      });
    } else {
      const users = readLocalArray(LS_USERS_KEY);
      const idx = users.findIndex((u) => (u.uid || u.id) === uid);
      if (idx !== -1) {
        const updated = {
          ...users[idx],
          ...updatePayload,
          ...(isApprove ? { verifiedAt: new Date().toISOString() } : {})
        };
        delete updated.password;
        users[idx] = updated;
        writeLocalArray(LS_USERS_KEY, users);
      }
      refreshLocalState();
    }

    await logActivity(
      isApprove ? 'APPROVE_USER' : 'EDIT_FASILITAS',
      `Admin ${isApprove ? 'menyetujui akun & menentukan fasilitas' : 'memperbarui fasilitas'} petugas ${userObj.nama}: ${allowedFacilityNames.join(', ')}.`
    );
    notifyCrossTabSync('users');
    document.getElementById('modal-user-facilities')?.classList.add('hidden');
    showToast(
      'success',
      isApprove ? 'Akun Petugas Aktif & Fasilitas Disimpan' : 'Fasilitas Petugas Diperbarui',
      `${userObj.nama} ditugaskan pada: ${allowedFacilityNames.join(', ')}.`
    );
  } catch (err) {
    safeDebugWarn('handleUserFacilitiesSubmit', err);
    showToast('error', 'Gagal Menyimpan', getSafeErrorMessage(err, 'Terjadi kesalahan saat menyimpan fasilitas petugas.'));
  }
}

function openAdminCreateUserModal() {
  if (!requireAdmin('mendaftarkan akun petugas')) return;
  const modal = document.getElementById('modal-admin-create-user');
  const form = document.getElementById('form-admin-create-user');
  const facContainer = document.getElementById('admin-new-user-facilities');
  if (!modal || !facContainer) return;
  if (form) form.reset();
  renderFacilityCheckboxesHtml(facContainer, [], [], 'admin-new-user-fac-check');
  modal.classList.remove('hidden');
}

async function handleAdminCreateUserSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('mendaftarkan akun petugas baru')) return;

  const nama = sanitizePlainText(document.getElementById('admin-new-user-nama')?.value || '', { maxLen: 80 });
  const unitTugas = sanitizePlainText(document.getElementById('admin-new-user-unit')?.value || '', { maxLen: 100 });
  const password = document.getElementById('admin-new-user-password')?.value || '';
  const checkedInputs = Array.from(
    document.querySelectorAll('#admin-new-user-facilities input[name="admin-new-user-fac-check"]:checked')
  );

  if (!nama || !unitTugas) {
    showToast('warning', 'Data Belum Lengkap', 'Isi nama lengkap petugas dan unit/lokasi tugas.');
    return;
  }
  if (!/^[a-zA-Z0-9\s.,'-]{2,80}$/.test(nama)) {
    showToast('warning', 'Nama Tidak Valid', 'Masukkan nama petugas 2-80 karakter yang valid.');
    return;
  }
  const pwCheck = validatePasswordStrength(password);
  if (!pwCheck.valid) {
    showToast('warning', 'Kata Sandi Belum Memenuhi Syarat', pwCheck.message);
    return;
  }
  if (checkedInputs.length === 0) {
    showToast('warning', 'Fasilitas Belum Dipilih', 'Pilih minimal satu fasilitas yang ditugaskan untuk petugas ini.');
    return;
  }

  const slug =
    nama
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '.')
      .replace(/^\.+|\.+$/g, '') || 'petugas';
  const email = sanitizeEmailInput(`${slug}@petugas.sikarcis.id`);

  const duplicate = state.users.some(
    (u) =>
      String(u.nama || '').trim().toLowerCase() === nama.toLowerCase() ||
      sanitizeEmailInput(u.email) === email
  );
  if (duplicate) {
    showToast('warning', 'Nama Sudah Terdaftar', `Akun dengan nama "${nama}" sudah terdaftar.`);
    return;
  }

  const allowedFacilityIds = checkedInputs.map((el) => sanitizePlainText(el.value, { maxLen: 100 })).filter(Boolean);
  const allowedFacilityNames = checkedInputs
    .map((el) => sanitizePlainText(el.getAttribute('data-fac-name') || '', { maxLen: 120 }))
    .filter(Boolean);

  try {
    if (state.mode === 'cloud') {
      const secAuth = getSecondaryAuth();
      if (!secAuth) {
        throw createSafeUserError('Layanan autentikasi cloud belum siap.');
      }
      const cred = await createUserWithEmailAndPassword(secAuth, email, password);
      const newUid = cred.user.uid;
      await signOut(secAuth).catch(() => {});

      await setDoc(doc(db, COL_USERS, newUid), {
        uid: newUid,
        nama,
        nip: '-',
        unitTugas,
        noHp: '-',
        email,
        loginType: 'nama',
        role: 'user',
        status: 'approved',
        allowedFacilityIds,
        allowedFacilityNames,
        verifiedBy: state.currentUser.email,
        createdAt: serverTimestamp(),
        verifiedAt: serverTimestamp()
      });
    } else {
      const newUid = generateId('usr');
      const salt = generateSaltHex(16);
      const { hash } = await hashPasswordLocal(password, salt);
      const users = readLocalArray(LS_USERS_KEY);
      users.unshift({
        uid: newUid,
        id: newUid,
        nama,
        nip: '-',
        unitTugas,
        noHp: '-',
        email,
        loginType: 'nama',
        passwordHash: hash,
        passwordSalt: salt,
        role: 'user',
        status: 'approved',
        allowedFacilityIds,
        allowedFacilityNames,
        verifiedBy: state.currentUser.email,
        createdAt: new Date().toISOString(),
        verifiedAt: new Date().toISOString()
      });
      writeLocalArray(LS_USERS_KEY, users);
      refreshLocalState();
    }

    await logActivity(
      'DAFTAR_AKUN',
      `Admin mendaftarkan akun petugas "${nama}" (${unitTugas}) dengan fasilitas: ${allowedFacilityNames.join(', ')}.`
    );
    notifyCrossTabSync('users');
    document.getElementById('modal-admin-create-user')?.classList.add('hidden');
    showToast(
      'success',
      'Akun Petugas Berhasil Didaftarkan',
      `Akun "${nama}" aktif dengan fasilitas: ${allowedFacilityNames.join(', ')}.`
    );
  } catch (err) {
    safeDebugWarn('handleAdminCreateUserSubmit', err);
    showToast('error', 'Gagal Mendaftarkan Akun', getSafeErrorMessage(err, 'Gagal mendaftarkan akun petugas.'));
  }
}

async function handleUserStatusDecision(uid, newStatus) {
  if (!requireAdmin('memverifikasi akun pengguna')) return;
  if (newStatus === 'approved') {
    openUserFacilitiesModal(uid, true);
    return;
  }
  const userObj = state.users.find((u) => (u.uid || u.id) === uid);
  if (!userObj) return;
  if (isAdminEmail(userObj.email) || userObj.role === 'admin' || uid === state.currentUser?.uid) {
    showToast('warning', 'Tidak Dapat Diubah', 'Status akun Administrator utama tidak dapat dinonaktifkan.');
    return;
  }

  const isApprove = false;
  const confirmed = await showConfirmModal({
    title: isApprove ? 'Setujui Pendaftaran Akun Petugas?' : 'Tolak / Nonaktifkan Akun Petugas?',
    message: isApprove
      ? `Akun "${userObj.nama}" (${userObj.unitTugas || '-'}) akan diaktifkan dan dapat masuk sebagai Petugas untuk mengajukan permintaan karcis serta mengembalikan sisa seri.`
      : `Akun "${userObj.nama}" (${userObj.unitTugas || '-'}) tidak akan diizinkan masuk ke dalam sistem SI-KARCIS.`,
    confirmText: isApprove ? 'Ya, Setujui Akun' : 'Ya, Tolak / Nonaktifkan',
    variant: isApprove ? 'primary' : 'danger'
  });

  if (!confirmed) return;

  try {
    if (state.mode === 'cloud') {
      await updateDoc(doc(db, COL_USERS, uid), {
        status: newStatus,
        password: deleteField(),
        verifiedBy: state.currentUser.email,
        updatedAt: serverTimestamp(),
        verifiedAt: serverTimestamp()
      });
    } else {
      const users = readLocalArray(LS_USERS_KEY);
      const idx = users.findIndex((u) => (u.uid || u.id) === uid);
      if (idx !== -1) {
        users[idx].status = newStatus;
        users[idx].verifiedBy = state.currentUser.email;
        users[idx].verifiedAt = new Date().toISOString();
        delete users[idx].password;
        writeLocalArray(LS_USERS_KEY, users);
      }
      refreshLocalState();
    }

    await logActivity(
      isApprove ? 'APPROVE_USER' : 'REJECT_USER',
      `Admin mengubah status akun ${userObj.nama} (${userObj.unitTugas || '-'}) menjadi ${newStatus.toUpperCase()}.`
    );

    showToast(
      isApprove ? 'success' : 'warning',
      isApprove ? 'Akun Petugas Disetujui' : 'Status Akun Diperbarui',
      `Akun ${userObj.nama} kini berstatus ${isApprove ? 'AKTIF' : 'DITOLAK / NONAKTIF'}.`
    );
  } catch (err) {
    safeDebugWarn('handleUserStatusDecision', err);
    showToast('error', 'Gagal Memperbarui Akun', getSafeErrorMessage(err, 'Terjadi kesalahan saat menyimpan status akun.'));
  }
}

async function handleDeleteUser(uid) {
  if (!requireAdmin('menghapus akun petugas')) return;
  const userObj = state.users.find((u) => (u.uid || u.id) === uid);
  if (!userObj) return;

  if (
    isAdminEmail(userObj.email) ||
    userObj.role === 'admin' ||
    uid === state.currentUser?.uid
  ) {
    showToast('warning', 'Tidak Dapat Dihapus', 'Akun Administrator utama tidak dapat dihapus.');
    return;
  }

  const confirmed = await showConfirmModal({
    title: 'Hapus Akun Petugas Ini?',
    message: `Akun "${userObj.nama}" (${userObj.unitTugas || '-'}) akan dihapus permanen dari daftar Akun Petugas dan tidak dapat digunakan untuk masuk lagi.`,
    confirmText: 'Ya, Hapus Akun',
    variant: 'danger'
  });

  if (!confirmed) return;

  try {
    if (state.mode === 'cloud') {
      await deleteDoc(doc(db, COL_USERS, uid));
    } else {
      const users = readLocalArray(LS_USERS_KEY).filter((u) => (u.uid || u.id) !== uid);
      writeLocalArray(LS_USERS_KEY, users);

      try {
        const rawSession = localStorage.getItem(LS_SESSION_KEY);
        if (rawSession) {
          const parsed = JSON.parse(rawSession);
          if (parsed && (parsed.uid || parsed.id) === uid) {
            localStorage.removeItem(LS_SESSION_KEY);
          }
        }
      } catch {
        // ignore
      }

      refreshLocalState();
    }

    await logActivity(
      'DELETE_USER',
      `Admin menghapus akun petugas: ${userObj.nama} (${userObj.unitTugas || '-'}).`
    );

    showToast(
      'success',
      'Akun Dihapus',
      `Akun "${userObj.nama}" telah dihapus dan tidak tampil lagi di daftar Akun Petugas.`
    );
  } catch (err) {
    safeDebugWarn('handleDeleteUser', err);
    showToast('error', 'Gagal Menghapus Akun', getSafeErrorMessage(err, 'Terjadi kesalahan saat menghapus akun petugas.'));
  }
}

/* ==========================================================================
   11. PORTAL KHUSUS PETUGAS / USER (PENGAJUAN PERMINTAAN & RETUR SERI)
   ========================================================================== */

function getMyRequests() {
  if (!state.currentUser) return [];
  const uid = state.currentUser.uid;
  const email = sanitizeEmailInput(state.currentUser.email);
  return state.requests.filter(
    (r) => r.userUid === uid || (!r.userUid && sanitizeEmailInput(r.userEmail) === email)
  );
}

function getMyDistributions() {
  if (!state.currentUser) return [];
  const uid = state.currentUser.uid;
  const email = sanitizeEmailInput(state.currentUser.email);

  return state.distributions.filter((d) => {
    if (d.userUid && d.userUid === uid) return true;
    if (!d.userUid && d.userEmail && sanitizeEmailInput(d.userEmail) === email) return true;
    return false;
  });
}

function updateUserRequestPreview() {
  const rawVal = document.getElementById('req-facility')?.value || '';
  const jmlInput = document.getElementById('req-jumlah');
  const jml = Math.max(0, parseInt(jmlInput?.value || '0', 10) || 0);
  const selectedGroup = parseReqKarcisOptionValue(rawVal);

  const tarif = selectedGroup ? Number(selectedGroup.tarifSatuan) || 0 : 0;
  const bdl = toBendelLembar(jml);
  const nominal = jml * tarif;

  const stokSeriEl = document.getElementById('preview-req-stok-seri');
  const bdlEl = document.getElementById('preview-req-bendel');
  const nomEl = document.getElementById('preview-req-nominal');

  if (selectedGroup) {
    if (jmlInput) jmlInput.max = String(selectedGroup.sisaStok);
    if (stokSeriEl) {
      stokSeriEl.textContent = `${selectedGroup.namaFasilitas} • Seri ${selectedGroup.kodeHuruf} (Sisa ${formatNumber(selectedGroup.sisaStok)} Lembar)`;
    }
  } else {
    if (jmlInput) jmlInput.removeAttribute('max');
    if (stokSeriEl) stokSeriEl.textContent = 'Pilih karcis terlebih dahulu';
  }
  if (bdlEl) bdlEl.textContent = bdl.formatted;
  if (nomEl) nomEl.textContent = formatRupiah(nominal);
}

function renderUserPortalView() {
  if (!state.currentUser) return;
  populateUserRequestKarcisSelect();

  const myReqs = getMyRequests();
  const myDists = getMyDistributions();

  const pendingReqs = myReqs.filter((r) => r.statusPermintaan === 'Menunggu').length;
  // Total Karcis Diterima: hanya karcis yang masih dipegang Petugas saat ini (Belum Setor)
  const heldDists = myDists.filter((d) => d.statusSetoran !== 'Lunas Setor');
  // Karcis Terpakai & Nominal: hanya karcis yang sudah disetorkan (Lunas Setor)
  const depositedDists = myDists.filter((d) => d.statusSetoran === 'Lunas Setor');

  const totalDiterima = heldDists.reduce(
    (s, d) => s + Math.max(0, (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0)),
    0
  );
  const totalTerpakai = depositedDists.reduce((s, d) => s + (Number(d.jumlahTerjual) || 0), 0);
  const totalRetur = depositedDists.reduce((s, d) => s + (Number(d.jumlahRetur) || 0), 0);
  const totalNominal = depositedDists.reduce((s, d) => s + (Number(d.totalNominal) || 0), 0);

  const elPending = document.getElementById('user-kpi-pending');
  const elDiterima = document.getElementById('user-kpi-diterima');
  const elDiterimaBdl = document.getElementById('user-kpi-diterima-bdl');
  const elTerpakai = document.getElementById('user-kpi-terpakai');
  const elNominal = document.getElementById('user-kpi-nominal');
  const elRetur = document.getElementById('user-kpi-retur');

  if (elPending) elPending.textContent = `${pendingReqs} Pengajuan`;
  if (elDiterima) elDiterima.textContent = `${formatNumber(totalDiterima)} Lembar`;
  if (elDiterimaBdl) elDiterimaBdl.textContent = `${formatBendelLembarDinas(totalDiterima)} (Dipegang Saat Ini)`;
  if (elTerpakai) elTerpakai.textContent = `${formatNumber(totalTerpakai)} Lembar`;
  if (elNominal) elNominal.textContent = `Sudah Disetor: ${formatRupiah(totalNominal)}`;
  if (elRetur) elRetur.textContent = `${formatNumber(totalRetur)} Lembar`;

  populateUserReturBatchSelect(myDists);

  // 1. Render Tabel Karcis Diterima & Status Setoran Karcis
  const distBody = document.getElementById('user-dist-table-body');
  const distMobile = document.getElementById('user-dist-mobile-cards');

  if (distBody && distMobile) {
    if (myDists.length === 0) {
      distBody.innerHTML = `
        <tr>
          <td colspan="8" class="py-10 text-center text-slate-400">
            Belum ada karcis yang diterima pada TA ${escapeHtml(state.tahun)}. Silakan ajukan permintaan karcis pada formulir di atas.
          </td>
        </tr>
      `;
      distMobile.innerHTML = `<div class="py-8 text-center text-slate-400 text-xs">Belum ada karcis yang diterima.</div>`;
    } else {
      distBody.innerHTML = myDists
        .map((d) => {
          const isLunas = d.statusSetoran === 'Lunas Setor';
          const isPendingSetoran = !isLunas && hasPendingSetoranForDist(d.id);
          const alreadyReturned = (Number(d.jumlahRetur) || 0) > 0;
          const heldQty = Math.max(0, (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0));
          const displayTerjualQty = isLunas ? Number(d.jumlahTerjual) || 0 : 0;
          const displayNominal = isLunas ? Number(d.totalNominal) || 0 : 0;

          const statusPill = isLunas
            ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">Lunas Setor</span>'
            : isPendingSetoran
            ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-50 text-blue-700 border border-blue-200">Menunggu Verifikasi</span>'
            : '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200">Belum Setor</span>';

          const actionBtn =
            heldQty <= 0 || isLunas || isPendingSetoran
              ? `<button type="button" data-open-retur="${escapeHtml(d.id)}" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition">
                  Lihat Detail Seri
                </button>`
              : `<button type="button" data-open-retur="${escapeHtml(d.id)}" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition">
                  Setor Karcis
                </button>`;

          const terpakaiHtml = isLunas
            ? `<span class="inline-block max-w-full break-all font-mono-seri font-semibold text-emerald-700 text-xs">${escapeHtml(d.seriTerjual || '-')}</span>`
            : `<span class="text-xs text-slate-400 italic">${isPendingSetoran ? 'Menunggu verifikasi Admin' : 'Belum disetorkan'}</span>`;

          return `
            <tr class="hover:bg-slate-50/80 transition">
              <td class="py-3 px-3.5 whitespace-nowrap font-medium text-slate-700 align-top">${formatDateShort(d.tanggal)}</td>
              <td class="py-3 px-3.5 align-top min-w-[150px] portal-safe-wrap">
                <p class="font-bold text-slate-900 break-words">${escapeHtml(d.jenisFasilitas)}</p>
                <p class="text-[11px] text-slate-500">${formatRupiah(d.tarifSatuan)} / lembar</p>
              </td>
              <td class="py-3 px-3.5 align-top portal-safe-wrap">
                <span class="inline-block max-w-full break-all px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 font-mono-seri font-bold text-xs">${escapeHtml(d.seriKeluar)}</span>
                <p class="text-[11px] text-slate-500 mt-0.5">${formatNumber(d.jumlahKeluar)} Lembar</p>
              </td>
              <td class="py-3 px-3.5 align-top portal-safe-wrap">
                ${terpakaiHtml}
                <p class="text-[11px] text-slate-500 mt-0.5">Terpakai: <strong>${formatNumber(displayTerjualQty)} Lembar</strong></p>
              </td>
              <td class="py-3 px-3.5 align-top portal-safe-wrap">
                <span class="inline-block max-w-full break-all font-mono-seri font-semibold ${alreadyReturned ? 'text-amber-700' : 'text-slate-400'} text-xs">${escapeHtml(d.seriRetur || '-')}</span>
                <p class="text-[11px] text-slate-500 mt-0.5">Sisa Dikembalikan: <strong>${formatNumber(d.jumlahRetur || 0)} Lembar</strong></p>
              </td>
              <td class="py-3 px-3.5 text-right font-extrabold text-emerald-700 tabular-nums align-top whitespace-nowrap">${formatRupiah(displayNominal)}</td>
              <td class="py-3 px-3.5 text-center align-top whitespace-nowrap">${statusPill}</td>
              <td class="py-3 px-3.5 text-right align-top whitespace-nowrap">${actionBtn}</td>
            </tr>
          `;
        })
        .join('');

      distMobile.innerHTML = myDists
        .map((d) => {
          const isLunas = d.statusSetoran === 'Lunas Setor';
          const isPendingSetoran = !isLunas && hasPendingSetoranForDist(d.id);
          const heldQty = Math.max(0, (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0));
          const locked = heldQty <= 0 || isLunas || isPendingSetoran;
          const displayTerjualQty = isLunas ? Number(d.jumlahTerjual) || 0 : 0;
          const displayNominal = isLunas ? Number(d.totalNominal) || 0 : 0;
          const statusLabel = isLunas ? 'Lunas Setor' : isPendingSetoran ? 'Menunggu Verifikasi' : 'Belum Setor';
          const statusCls = isLunas
            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
            : isPendingSetoran
            ? 'bg-blue-50 text-blue-700 border border-blue-200'
            : 'bg-amber-50 text-amber-800 border border-amber-200';
          return `
            <div class="rounded-xl border border-slate-200 p-4 space-y-2.5 bg-white overflow-hidden portal-safe-wrap">
              <div class="flex flex-wrap items-start justify-between gap-2 min-w-0">
                <div class="min-w-0 flex-1">
                  <p class="font-bold text-slate-900 text-sm break-words">${escapeHtml(d.jenisFasilitas)}</p>
                  <p class="text-xs text-slate-500 break-words">${formatDateShort(d.tanggal)} • ${formatRupiah(d.tarifSatuan)} / lembar</p>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${statusCls}">${escapeHtml(statusLabel)}</span>
              </div>
              <div class="rounded-lg bg-slate-50 p-2.5 text-xs space-y-1 font-mono-seri portal-safe-wrap">
                <p class="break-words">Diterima: <strong class="text-blue-700 break-all">${escapeHtml(d.seriKeluar)}</strong> (${formatNumber(d.jumlahKeluar)} Lembar)</p>
                <p class="break-words">Terpakai: <strong class="text-emerald-700 break-all">${isLunas ? escapeHtml(d.seriTerjual || '-') : 'Belum disetorkan'}</strong> (${formatNumber(displayTerjualQty)} Lembar)</p>
                <p class="break-words">Dikembalikan: <strong class="text-amber-700 break-all">${escapeHtml(d.seriRetur || '-')}</strong> (${formatNumber(d.jumlahRetur || 0)} Lembar)</p>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                <span class="font-extrabold text-emerald-700 text-sm">${formatRupiah(displayNominal)}</span>
                <button type="button" data-open-retur="${escapeHtml(d.id)}" class="px-3 py-1.5 rounded-xl ${
                  locked ? 'bg-slate-100 text-slate-700' : 'bg-emerald-600 text-white'
                } text-xs font-bold shrink-0">
                  ${locked ? 'Detail Seri' : 'Setor Karcis'}
                </button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  // 2. Render Tabel Status Pengajuan & Setoran Saya
  const reqBody = document.getElementById('user-requests-table-body');
  const reqMobile = document.getElementById('user-requests-mobile-cards');

  if (reqBody && reqMobile) {
    if (myReqs.length === 0) {
      reqBody.innerHTML = `
        <tr>
          <td colspan="6" class="py-8 text-center text-slate-400">Belum ada pengajuan permintaan atau setoran karcis.</td>
        </tr>
      `;
      reqMobile.innerHTML = `<div class="py-6 text-center text-slate-400 text-xs">Belum ada pengajuan atau setoran karcis.</div>`;
    } else {
      reqBody.innerHTML = myReqs
        .map((r) => {
          const isSetoran = isSetoranPengajuan(r);
          const isRetur = isReturPengajuan(r);
          const bdl = toBendelLembar(r.jumlahDiminta);
          const typePill = isSetoran
            ? '<span class="inline-block mb-0.5 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">Setoran &amp; Sisa</span>'
            : isRetur
            ? '<span class="inline-block mb-0.5 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">Pengembalian Karcis</span>'
            : '<span class="inline-block mb-0.5 px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200">Permintaan Karcis</span>';

          const jmlColHtml = isSetoran
            ? `<span class="font-bold text-emerald-700">Pakai ${formatNumber(r.jumlahDigunakan ?? 0)} Lbr (${formatRupiah(r.nominalSetoran || 0)})</span>
               <span class="block text-[11px] text-amber-700">Sisa kembali: ${formatNumber(r.jumlahSisaDikembalikan ?? 0)} Lbr</span>`
            : `<span class="font-bold text-slate-900">${formatNumber(r.jumlahDiminta)} Lembar</span>
               <span class="block text-[11px] text-slate-500">(${bdl.shortFormatted})</span>`;

          let badge = '';
          let infoSeri = '';
          if (r.statusPermintaan === 'Disetujui') {
            badge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">Disetujui Admin</span>';
            if (isSetoran) {
              infoSeri = `<div class="space-y-0.5">
                <span class="inline-block px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-mono-seri font-bold text-xs">Pakai: ${escapeHtml(r.seriDigunakan || '-')}</span>
                ${Number(r.jumlahSisaDikembalikan) > 0 ? `<span class="block text-[11px] font-mono-seri text-amber-800">Sisa: ${escapeHtml(r.seriDiberikan || r.seriReturDiajukan || '-')}</span>` : ''}
              </div>`;
            } else {
              infoSeri = `<span class="px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 font-mono-seri font-bold text-xs">${escapeHtml(r.seriDiberikan || r.seriReturDiajukan || '-')}</span>`;
            }
          } else if (r.statusPermintaan === 'Ditolak') {
            badge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">Ditolak</span>';
            infoSeri = `<span class="text-xs text-rose-600 font-medium">Alasan: ${escapeHtml(r.alasanPenolakan || 'Ditolak Admin')}</span>`;
          } else {
            badge = '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-800 border border-amber-300">Menunggu Admin</span>';
            infoSeri = isSetoran
              ? `<span class="text-xs text-emerald-700 font-mono-seri">Menunggu verifikasi setoran (${escapeHtml(r.seriReturDiajukan || '-')})</span>`
              : isRetur
              ? `<span class="text-xs text-amber-700 font-mono-seri">${escapeHtml(r.seriReturDiajukan || 'Menunggu verifikasi pengembalian')}</span>`
              : '<span class="text-xs text-slate-400 italic">Menunggu alokasi nomor seri oleh Admin</span>';
          }

          return `
            <tr class="hover:bg-slate-50/80 transition">
              <td class="py-3 px-3.5 whitespace-nowrap font-medium text-slate-700 align-top">${formatDateShort(r.tanggalPermintaan)}</td>
              <td class="py-3 px-3.5 align-top min-w-[150px] portal-safe-wrap">
                ${typePill}
                <p class="font-bold text-slate-900 break-words">${escapeHtml(r.jenisFasilitas)}${r.kodeSeriDiminta ? ` <span class="text-xs font-mono-seri text-blue-700">[Seri ${escapeHtml(r.kodeSeriDiminta)}]</span>` : ''}</p>
              </td>
              <td class="py-3 px-3.5 tabular-nums align-top whitespace-nowrap">${jmlColHtml}</td>
              <td class="py-3 px-3.5 text-slate-600 align-top max-w-[220px] portal-safe-wrap break-words">${escapeHtml(r.catatan || '-')}</td>
              <td class="py-3 px-3.5 text-center align-top whitespace-nowrap">${badge}</td>
              <td class="py-3 px-3.5 align-top portal-safe-wrap break-words">${infoSeri}</td>
            </tr>
          `;
        })
        .join('');

      reqMobile.innerHTML = myReqs
        .map((r) => {
          const isSetoran = isSetoranPengajuan(r);
          const isRetur = isReturPengajuan(r);
          return `
          <div class="rounded-xl border border-slate-200 p-3.5 space-y-1.5 bg-white overflow-hidden portal-safe-wrap">
            <div class="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <div class="min-w-0 flex-1">
                <span class="text-[10px] font-bold ${isSetoran ? 'text-emerald-700' : isRetur ? 'text-amber-700' : 'text-blue-700'}">${isSetoran ? 'Setoran & Sisa' : isRetur ? 'Pengembalian' : 'Permintaan'}</span>
                <p class="font-bold text-slate-900 text-xs break-words">${escapeHtml(r.jenisFasilitas)}${r.kodeSeriDiminta ? ` (Seri ${escapeHtml(r.kodeSeriDiminta)})` : ''}</p>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                r.statusPermintaan === 'Disetujui'
                  ? 'bg-emerald-50 text-emerald-700'
                  : r.statusPermintaan === 'Ditolak'
                  ? 'bg-rose-50 text-rose-700'
                  : 'bg-amber-100 text-amber-800'
              }">${escapeHtml(r.statusPermintaan)}</span>
            </div>
            <p class="text-xs text-slate-600 break-words">${formatDateShort(r.tanggalPermintaan)} • ${
              isSetoran
                ? `<strong>Pakai ${formatNumber(r.jumlahDigunakan ?? 0)} Lbr (${formatRupiah(r.nominalSetoran || 0)})</strong> • Sisa ${formatNumber(r.jumlahSisaDikembalikan ?? 0)} Lbr`
                : `<strong>${formatNumber(r.jumlahDiminta)} Lembar</strong>`
            }</p>
            <p class="text-[11px] text-slate-500 break-words">Keterangan: ${escapeHtml(r.catatan || '-')}</p>
            ${
              r.seriDiberikan || r.seriReturDiajukan || r.seriDigunakan
                ? `<p class="text-xs font-mono-seri font-bold text-blue-700 break-all">Seri: ${escapeHtml(isSetoran ? `${r.seriDigunakan || '-'} | Sisa: ${r.seriDiberikan || r.seriReturDiajukan || '-'}` : r.seriDiberikan || r.seriReturDiajukan)}</p>`
                : ''
            }
            ${
              r.statusPermintaan === 'Ditolak' && r.alasanPenolakan
                ? `<p class="text-xs text-rose-600 font-medium break-words">Alasan: ${escapeHtml(r.alasanPenolakan)}</p>`
                : ''
            }
          </div>
        `;
        })
        .join('');
    }
  }
}

export function calculateSetoranBreakdown(distObj, jumlahDigunakanInput) {
  const jumlahKeluar = Number(distObj.jumlahKeluar) || 0;
  const prevRetur = Number(distObj.jumlahRetur) || 0;
  const heldQty = Math.max(0, jumlahKeluar - prevRetur);
  const used = Math.max(0, Math.min(heldQty, Math.floor(Number(jumlahDigunakanInput) || 0)));
  const sisa = heldQty - used;
  const tarif = Number(distObj.tarifSatuan) || 0;
  const totalNominal = used * tarif;

  const parsed = parseSeriRange(distObj.seriKeluar);
  if (!parsed) {
    const newTotalRetur = prevRetur + sisa;
    return {
      jumlahKeluar,
      heldQty,
      jumlahTerjual: used,
      jumlahSisa: sisa,
      newTotalRetur,
      totalNominal,
      seriTerjual: used > 0 ? `${formatNumber(used)} Lembar` : 'Habis Dikembalikan (0 Terpakai)',
      seriSisa: sisa > 0 ? `${formatNumber(sisa)} Lembar` : '-',
      seriTotalRetur: newTotalRetur > 0 ? `${formatNumber(newTotalRetur)} Lembar` : '-',
      returnStart: null,
      returnEnd: null,
      kodeHuruf: ''
    };
  }

  const { kodeHuruf, start, end } = parsed;
  const activeStart = start;
  const activeEnd = end - prevRetur;

  const seriTerjual =
    used > 0
      ? formatSeriRange(kodeHuruf, activeStart, activeStart + used - 1)
      : 'Habis Dikembalikan (0 Terpakai)';

  let seriSisa = '-';
  let returnStart = null;
  let returnEnd = null;
  if (sisa > 0) {
    returnStart = activeStart + used;
    returnEnd = activeEnd;
    seriSisa = formatSeriRange(kodeHuruf, returnStart, returnEnd);
  }

  const newTotalRetur = prevRetur + sisa;
  const seriTotalRetur =
    newTotalRetur > 0 ? formatSeriRange(kodeHuruf, end - newTotalRetur + 1, end) : '-';

  return {
    jumlahKeluar,
    heldQty,
    jumlahTerjual: used,
    jumlahSisa: sisa,
    newTotalRetur,
    totalNominal,
    seriTerjual,
    seriSisa,
    seriTotalRetur,
    returnStart,
    returnEnd,
    kodeHuruf
  };
}

function hasPendingSetoranForDist(distId) {
  if (!distId) return false;
  return state.requests.some(
    (r) => isReturPengajuan(r) && r.statusPermintaan === 'Menunggu' && r.distribusiId === distId
  );
}

function populateUserReturBatchSelect(myDistsArg) {
  const selectEl = document.getElementById('user-retur-batch');
  if (!selectEl) return;

  const prevVal = selectEl.value;
  const myDists = Array.isArray(myDistsArg) ? myDistsArg : getMyDistributions();
  const depositableDists = myDists.filter(
    (d) =>
      d.statusSetoran !== 'Lunas Setor' &&
      !hasPendingSetoranForDist(d.id) &&
      (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0) > 0
  );

  selectEl.innerHTML = '';

  if (depositableDists.length === 0) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '-- Belum ada karcis dipegang yang perlu disetorkan --';
    selectEl.appendChild(emptyOpt);
  } else {
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = '-- Pilih Karcis yang Akan Disetorkan --';
    selectEl.appendChild(defaultOpt);

    depositableDists.forEach((d) => {
      const prevRetur = Number(d.jumlahRetur) || 0;
      const heldQty = Math.max(0, (Number(d.jumlahKeluar) || 0) - prevRetur);
      const parsed = parseSeriRange(d.seriKeluar);
      const heldSeriRange =
        parsed && heldQty > 0
          ? formatSeriRange(parsed.kodeHuruf, parsed.start, parsed.end - prevRetur)
          : d.seriKeluar;
      const opt = document.createElement('option');
      opt.value = `dist:${d.id}`;
      opt.textContent = `${d.jenisFasilitas} • Seri ${heldSeriRange} (${formatNumber(heldQty)} Lbr • ${formatRupiah(d.tarifSatuan)}/lbr)`;
      selectEl.appendChild(opt);
    });
  }

  if (prevVal && Array.from(selectEl.options).some((o) => o.value === prevVal)) {
    selectEl.value = prevVal;
  } else if (depositableDists.length === 1) {
    selectEl.value = `dist:${depositableDists[0].id}`;
  }

  updateUserDirectReturPreview();
}

function updateUserDirectReturPreview() {
  const selectEl = document.getElementById('user-retur-batch');
  const jmlInput = document.getElementById('user-retur-jumlah-input');
  const summaryEl = document.getElementById('preview-user-retur-summary');
  if (!selectEl || !jmlInput || !summaryEl) return;

  const val = selectEl.value || '';

  if (val.startsWith('dist:')) {
    const distId = val.slice(5);
    const distObj = state.distributions.find((d) => d.id === distId);
    if (!distObj) {
      summaryEl.textContent = 'Pilih batch karcis yang masih Anda pegang untuk disetorkan.';
      return;
    }

    const prevRetur = Number(distObj.jumlahRetur) || 0;
    const heldQty = Math.max(0, (Number(distObj.jumlahKeluar) || 0) - prevRetur);
    jmlInput.min = '0';
    jmlInput.max = String(heldQty);

    const parsed = parseSeriRange(distObj.seriKeluar);
    const kodeHuruf = parsed?.kodeHuruf || suggestKodeFromFacilityName(distObj.jenisFasilitas);
    const heldSeri =
      parsed && heldQty > 0
        ? formatSeriRange(kodeHuruf, parsed.start, parsed.end - prevRetur)
        : distObj.seriKeluar;

    const rawStr = String(jmlInput.value ?? '').trim();
    if (rawStr === '') {
      summaryEl.innerHTML = `Karcis dipilih: <strong>${escapeHtml(distObj.jenisFasilitas)}</strong> • Dipegang: <strong class="font-mono-seri">${escapeHtml(heldSeri)}</strong> (<strong>${formatNumber(heldQty)} Lembar</strong> • ${formatRupiah(distObj.tarifSatuan)}/lbr). Masukkan jumlah lembar terpakai (0 s/d ${formatNumber(heldQty)}).`;
      return;
    }

    const rawNum = parseInt(rawStr, 10);
    const clampedUsed = Number.isNaN(rawNum) ? 0 : Math.max(0, Math.min(heldQty, rawNum));
    const calc = calculateSetoranBreakdown(distObj, clampedUsed);

    const sisaInfoHtml =
      calc.jumlahSisa > 0
        ? `Sisa Dikembalikan ke Admin: <strong class="font-mono-seri text-amber-800">${escapeHtml(calc.seriSisa)}</strong> (<strong>${formatNumber(calc.jumlahSisa)} Lembar</strong>)`
        : 'Sisa Dikembalikan: <strong class="text-emerald-700">0 Lembar (Habis Terpakai)</strong>';

    summaryEl.innerHTML = `Terpakai: <strong>${formatNumber(calc.jumlahTerjual)} Lembar</strong> (<span class="font-mono-seri">${escapeHtml(calc.seriTerjual)}</span>) • Nominal Setoran: <strong class="text-emerald-800">${formatRupiah(calc.totalNominal)}</strong> • ${sisaInfoHtml}`;
  } else {
    jmlInput.min = '0';
    jmlInput.removeAttribute('max');
    summaryEl.textContent = 'Pilih batch karcis aktif lalu masukkan jumlah lembar yang terjual / digunakan untuk menghitung nominal setoran dan sisa pengembalian.';
  }
}

function getPendingReturCountForDist(distId) {
  if (!distId) return 0;
  return state.requests
    .filter(
      (r) =>
        isReturPengajuan(r) &&
        r.statusPermintaan === 'Menunggu' &&
        r.distribusiId === distId
    )
    .reduce((sum, r) => sum + (Number(r.jumlahSisaDikembalikan ?? r.jumlahDiminta) || 0), 0);
}

async function submitPetugasSetoranPengajuan({ distObj, jumlahDigunakan, catatan = '' }) {
  if (!distObj) return false;

  if (distObj.statusSetoran === 'Lunas Setor') {
    showToast('warning', 'Sudah Lunas Setor', 'Batch karcis ini sudah disetorkan ke Admin.');
    return false;
  }
  if (hasPendingSetoranForDist(distObj.id)) {
    showToast('warning', 'Menunggu Verifikasi Admin', 'Ajuan setoran untuk batch karcis ini sudah dikirim dan masih menunggu persetujuan Admin.');
    return false;
  }

  const prevRetur = Number(distObj.jumlahRetur) || 0;
  const heldQty = Math.max(0, (Number(distObj.jumlahKeluar) || 0) - prevRetur);
  if (heldQty <= 0) {
    showToast('warning', 'Tidak Ada Karcis Dipegang', 'Batch karcis ini sudah tidak memiliki lembar tersisa untuk disetor.');
    return false;
  }
  if (jumlahDigunakan < 0 || jumlahDigunakan > heldQty) {
    showToast(
      'warning',
      'Melebihi Jumlah Dipegang',
      `Jumlah lembar digunakan harus antara 0 hingga ${formatNumber(heldQty)} lembar sesuai karcis yang masih Anda pegang.`
    );
    return false;
  }

  const calc = calculateSetoranBreakdown(distObj, jumlahDigunakan);
  const namaPetugas = state.currentUser.nama || state.currentUser.email || 'Petugas';
  const unitPetugas = state.currentUser.unitTugas || 'Petugas Lapangan';

  const autoCatatan =
    calc.jumlahSisa > 0
      ? `Setoran ${formatNumber(calc.jumlahTerjual)} lbr (${formatRupiah(calc.totalNominal)}), sisa ${formatNumber(calc.jumlahSisa)} lbr dikembalikan ke Admin`
      : `Setoran penuh ${formatNumber(calc.jumlahTerjual)} lbr (${formatRupiah(calc.totalNominal)}) — habis terpakai`;

  const payload = {
    tahun: String(state.tahun),
    jenisPengajuan: 'SETORAN',
    returMode: 'dist',
    tanggalPermintaan: getTodayISO(),
    facilityId: distObj.facilityId || '',
    jenisFasilitas: distObj.jenisFasilitas || '',
    tarifSatuan: Number(distObj.tarifSatuan) || 0,
    jumlahDiminta: heldQty,
    jumlahDigunakan: calc.jumlahTerjual,
    jumlahSisaDikembalikan: calc.jumlahSisa,
    nominalSetoran: calc.totalNominal,
    seriDigunakan: calc.seriTerjual,
    catatan: catatan || autoCatatan,
    userUid: state.currentUser.uid || '',
    userEmail: state.currentUser.email || '',
    namaPemohon: namaPetugas,
    unitTugas: unitPetugas,
    statusPermintaan: 'Menunggu',
    seriKeluarAsal: distObj.seriKeluar || '',
    seriReturDiajukan: calc.jumlahSisa > 0 ? calc.seriSisa : 'Habis Terpakai (0 Sisa)',
    seriDiberikan: '',
    alasanPenolakan: '',
    distribusiId: distObj.id
  };

  if (state.mode === 'cloud') {
    await addDoc(collection(db, COL_REQUESTS), {
      ...payload,
      createdAt: serverTimestamp()
    });
  } else {
    const reqs = readLocalArray(LS_REQUESTS_KEY);
    reqs.unshift({
      id: generateId('req_str'),
      ...payload,
      createdAt: new Date().toISOString()
    });
    writeLocalArray(LS_REQUESTS_KEY, reqs);
    refreshLocalState();
  }

  await logActivity(
    'AJUAN_SETORAN_KARCIS',
    `Petugas ${namaPetugas} mengajukan setoran ${formatNumber(calc.jumlahTerjual)} lbr ${payload.jenisFasilitas} (${formatRupiah(calc.totalNominal)})${
      calc.jumlahSisa > 0 ? ` dan mengembalikan sisa ${formatNumber(calc.jumlahSisa)} lbr (${calc.seriSisa})` : ''
    }.`
  );
  notifyCrossTabSync('requests');

  showToast(
    'success',
    'Ajuan Setoran Karcis Terkirim',
    `Setoran ${formatNumber(calc.jumlahTerjual)} lembar (${formatRupiah(calc.totalNominal)})${
      calc.jumlahSisa > 0 ? ` dan pengembalian sisa ${formatNumber(calc.jumlahSisa)} lembar` : ''
    } menunggu verifikasi Admin.`
  );
  return true;
}

async function handleUserDirectReturSubmit(e) {
  e.preventDefault();
  if (!state.currentUser) return;

  const selectEl = document.getElementById('user-retur-batch');
  const jmlInput = document.getElementById('user-retur-jumlah-input');
  const catatanInput = document.getElementById('user-retur-catatan-input');

  const val = sanitizePlainText(selectEl?.value || '', { maxLen: 120 });
  const rawJmlStr = String(jmlInput?.value ?? '').trim();
  const jumlahDigunakan = rawJmlStr === '' ? null : sanitizePositiveInt(rawJmlStr, { min: 0, max: 100000 });
  const catatan = sanitizePlainText(catatanInput?.value || '', { maxLen: 250 });

  if (!val || !val.startsWith('dist:')) {
    showToast('warning', 'Karcis Belum Dipilih', 'Pilih batch karcis yang masih Anda pegang untuk disetorkan.');
    return;
  }
  if (jumlahDigunakan === null) {
    showToast('warning', 'Jumlah Lembar Tidak Valid', 'Masukkan jumlah lembar karcis yang digunakan (angka 0 atau lebih).');
    return;
  }

  try {
    const distId = val.slice(5);
    const myDists = getMyDistributions();
    const distObj = myDists.find((d) => d.id === distId);
    if (!distObj) {
      showToast('error', 'Data Tidak Ditemukan', 'Batch distribusi karcis milik Anda tidak ditemukan.');
      return;
    }

    const submitted = await submitPetugasSetoranPengajuan({
      distObj,
      jumlahDigunakan,
      catatan
    });

    if (submitted) {
      if (jmlInput) jmlInput.value = '';
      if (catatanInput) catatanInput.value = '';
      updateUserDirectReturPreview();
    }
  } catch (err) {
    safeDebugWarn('handleUserDirectReturSubmit', err);
    showToast('error', 'Gagal Mengirim Setoran', getSafeErrorMessage(err, 'Terjadi kesalahan saat mengirim setoran karcis.'));
  }
}

async function handleUserRequestSubmit(e) {
  e.preventDefault();
  if (!state.currentUser) return;

  const tanggal = sanitizePlainText(document.getElementById('req-tanggal')?.value || getTodayISO(), { maxLen: 20 });
  const rawKarcisVal = document.getElementById('req-facility')?.value || '';
  const jumlah = sanitizePositiveInt(document.getElementById('req-jumlah')?.value || '0', { min: 1, max: 100000 });

  if (!rawKarcisVal) {
    showToast('warning', 'Karcis Belum Dipilih', 'Silakan pilih karcis berdasarkan seri yang tersedia.');
    return;
  }
  const selectedGroup = parseReqKarcisOptionValue(rawKarcisVal);
  if (!selectedGroup || selectedGroup.sisaStok <= 0) {
    showToast('warning', 'Stok Karcis Habis / Kosong', 'Karcis seri tersebut sedang habis/kosong.');
    return;
  }
  if (!isFacilityAllowedForUser(state.currentUser, selectedGroup.facilityId, selectedGroup.namaFasilitas)) {
    showToast('error', 'Fasilitas Tidak Diizinkan', 'Anda hanya dapat mengajukan karcis sesuai fasilitas yang ditentukan Admin.');
    return;
  }
  if (!jumlah) {
    showToast('warning', 'Jumlah Tidak Valid', 'Masukkan jumlah lembar karcis yang diminta (1 - 100.000 lembar).');
    return;
  }
  if (jumlah > selectedGroup.sisaStok) {
    showToast(
      'warning',
      'Melebihi Sisa Stok Seri',
      `Sisa stok untuk ${selectedGroup.namaFasilitas} Seri ${selectedGroup.kodeHuruf} adalah ${formatNumber(selectedGroup.sisaStok)} lembar.`
    );
    return;
  }

  const payload = {
    tahun: String(state.tahun),
    tanggalPermintaan: tanggal,
    facilityId: selectedGroup.facilityId,
    jenisFasilitas: selectedGroup.namaFasilitas,
    kodeSeriDiminta: selectedGroup.kodeHuruf,
    tarifSatuan: Number(selectedGroup.tarifSatuan) || 0,
    jumlahDiminta: jumlah,
    catatan: '',
    userUid: state.currentUser.uid,
    userEmail: state.currentUser.email,
    namaPemohon: state.currentUser.nama || state.currentUser.email,
    unitTugas: state.currentUser.unitTugas || 'Petugas Lapangan',
    statusPermintaan: 'Menunggu',
    seriDiberikan: '',
    alasanPenolakan: '',
    distribusiId: ''
  };

  try {
    if (state.mode === 'cloud') {
      await addDoc(collection(db, COL_REQUESTS), {
        ...payload,
        createdAt: serverTimestamp()
      });
    } else {
      const reqs = readLocalArray(LS_REQUESTS_KEY);
      reqs.unshift({
        id: generateId('req'),
        ...payload,
        createdAt: new Date().toISOString()
      });
      writeLocalArray(LS_REQUESTS_KEY, reqs);
      refreshLocalState();
    }

    await logActivity(
      'PENGAJUAN_KARCIS',
      `Petugas ${payload.namaPemohon} mengajukan permintaan ${formatNumber(jumlah)} lembar karcis ${selectedGroup.namaFasilitas} (Seri ${selectedGroup.kodeHuruf}).`
    );

    const form = document.getElementById('form-user-request');
    if (form) form.reset();
    const dateInput = document.getElementById('req-tanggal');
    if (dateInput) dateInput.value = getTodayISO();
    populateUserRequestKarcisSelect();

    showToast(
      'success',
      'Permintaan Karcis Terkirim',
      `Pengajuan ${formatNumber(jumlah)} lembar karcis ${selectedGroup.namaFasilitas} (Seri ${selectedGroup.kodeHuruf}) menunggu persetujuan Admin.`
    );
  } catch (err) {
    safeDebugWarn('handleUserRequestSubmit', err);
    showToast('error', 'Gagal Mengirim Permintaan', getSafeErrorMessage(err, 'Terjadi kesalahan saat menyimpan pengajuan.'));
  }
}

/* ==========================================================================
   12. VERIFIKASI PERMINTAAN KARCIS OLEH ADMIN (SETUJUI / TOLAK)
   ========================================================================== */

function renderAdminRequestsQueue() {
  updateTopbarNotificationBadge();

  const listBody = document.getElementById('notifications-list-body');
  const pendingPill = document.getElementById('notif-modal-pending-pill');
  const countAllEl = document.getElementById('notif-count-all');
  const countReqEl = document.getElementById('notif-count-req');
  const countReturEl = document.getElementById('notif-count-retur');

  const pendingAll = state.requests
    .filter((r) => r.statusPermintaan === 'Menunggu')
    .slice()
    .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));

  const pendingReqList = pendingAll.filter((r) => !isReturPengajuan(r));
  const pendingReturList = pendingAll.filter((r) => isReturPengajuan(r));

  if (pendingPill) pendingPill.textContent = `${pendingAll.length} Baru`;
  if (countAllEl) countAllEl.textContent = String(pendingAll.length);
  if (countReqEl) countReqEl.textContent = String(pendingReqList.length);
  if (countReturEl) countReturEl.textContent = String(pendingReturList.length);

  const tab = state.filters.notifTab || 'ALL';
  const tabBtns = [
    ['btn-notif-tab-all', 'ALL'],
    ['btn-notif-tab-req', 'PERMINTAAN'],
    ['btn-notif-tab-retur', 'RETUR']
  ];
  tabBtns.forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className =
      tab === key
        ? 'px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-700 text-white shadow-2xs transition'
        : 'px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 transition';
  });

  if (!listBody) return;

  const displayed =
    tab === 'PERMINTAAN'
      ? pendingReqList
      : tab === 'RETUR'
      ? pendingReturList
      : pendingAll;

  if (displayed.length === 0) {
    listBody.innerHTML = `
      <div class="py-10 px-4 text-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50">
        <p class="text-sm font-semibold text-slate-700">Belum Ada Pemberitahuan Baru</p>
        <p class="text-xs text-slate-500 mt-1">Ajuan karcis baru atau ajuan setoran &amp; pengembalian sisa karcis dari petugas akan tampil di sini.</p>
      </div>
    `;
    return;
  }

  listBody.innerHTML = displayed
    .map((r) => {
      const isSetoran = isSetoranPengajuan(r);
      const isRetur = isReturPengajuan(r);
      const bdl = toBendelLembar(r.jumlahDiminta);
      const badgeHtml = isSetoran
        ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-900 border border-emerald-300">Ajuan Setoran Karcis</span>'
        : isRetur
        ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">Ajuan Pengembalian Karcis</span>'
        : '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200">Ajuan Karcis Baru</span>';

      const approveBtn = isSetoran
        ? `<button type="button" data-retur-req-approve="${escapeHtml(r.id)}" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition">
             Setujui Setoran
           </button>`
        : isRetur
        ? `<button type="button" data-retur-req-approve="${escapeHtml(r.id)}" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition">
             Setujui Pengembalian
           </button>`
        : `<button type="button" data-req-approve="${escapeHtml(r.id)}" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition">
             Setujui
           </button>`;

      const rightSummaryHtml = isSetoran
        ? `<p class="text-xs font-extrabold text-emerald-700 tabular-nums">
             Setor: ${formatNumber(r.jumlahDigunakan ?? 0)} Lbr (${formatRupiah(r.nominalSetoran || 0)})
           </p>
           <p class="text-[11px] font-semibold ${Number(r.jumlahSisaDikembalikan) > 0 ? 'text-amber-700' : 'text-slate-500'}">
             Sisa kembali: ${formatNumber(r.jumlahSisaDikembalikan ?? 0)} Lbr
           </p>`
        : `<p class="text-xs font-extrabold ${isRetur ? 'text-amber-800' : 'text-blue-700'} tabular-nums">
             ${isRetur ? 'Dikembalikan' : 'Diminta'}: ${formatNumber(r.jumlahDiminta)} Lbr (${bdl.shortFormatted})
           </p>`;

      const detailBarHtml = isSetoran
        ? `<div class="text-xs font-mono-seri bg-emerald-50/80 border border-emerald-200 rounded-lg px-2.5 py-1.5 space-y-0.5 text-slate-800">
             <p>Terpakai: <strong class="text-emerald-800">${escapeHtml(r.seriDigunakan || '-')}</strong></p>
             <p>Sisa Dikembalikan: <strong class="text-amber-800">${Number(r.jumlahSisaDikembalikan) > 0 ? escapeHtml(r.seriReturDiajukan || '-') : 'Habis Terpakai (0 Lembar Sisa)'}</strong></p>
           </div>`
        : isRetur && r.seriReturDiajukan
        ? `<p class="text-xs font-mono-seri text-amber-900 bg-amber-100/70 border border-amber-200 rounded-lg px-2.5 py-1">Seri Diretur: <strong>${escapeHtml(r.seriReturDiajukan)}</strong></p>`
        : '';

      return `
        <div class="rounded-xl border ${isSetoran ? 'border-emerald-200 bg-emerald-50/20' : isRetur ? 'border-amber-200 bg-amber-50/30' : 'border-slate-200 bg-white'} p-4 space-y-2.5 shadow-2xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            ${badgeHtml}
            <span class="text-[11px] font-mono-seri text-slate-500">${formatDateShort(r.tanggalPermintaan)}</span>
          </div>
          <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
            <div>
              <p class="text-sm font-bold text-slate-900">${escapeHtml(r.namaPemohon)}</p>
              <p class="text-xs text-slate-500">${escapeHtml(r.unitTugas || formatActorLabel(r.userEmail) || 'Petugas')}</p>
            </div>
            <div class="sm:text-right">
              <p class="text-xs font-bold text-slate-900">${escapeHtml(r.jenisFasilitas)}</p>
              ${rightSummaryHtml}
            </div>
          </div>
          ${detailBarHtml}
          <p class="text-xs text-slate-600">Keterangan: <span class="font-medium text-slate-800">${escapeHtml(r.catatan || '-')}</span></p>
          <div class="pt-2 border-t border-slate-200/70 flex items-center justify-end gap-2">
            ${approveBtn}
            <button type="button" data-req-reject="${escapeHtml(r.id)}" class="px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold transition">
              Tolak
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function openApproveRequestModal(reqId) {
  if (!requireAdmin('menyetujui permintaan karcis')) return;
  const reqObj = state.requests.find((r) => r.id === reqId);
  if (!reqObj) return;

  const modal = document.getElementById('modal-approve-request');
  const idInput = document.getElementById('approve-req-id');
  const pemohonEl = document.getElementById('approve-req-pemohon');
  const fasEl = document.getElementById('approve-req-fasilitas');
  const jmlEl = document.getElementById('approve-req-jumlah');
  const stockSelect = document.getElementById('approve-req-stock');

  if (!modal || !idInput || !stockSelect) return;

  idInput.value = reqObj.id;
  if (pemohonEl) pemohonEl.textContent = `${reqObj.namaPemohon} (${reqObj.unitTugas || formatActorLabel(reqObj.userEmail)})`;
  const reqKodeSeri = normalizeKodeSeri(reqObj.kodeSeriDiminta || '');
  if (fasEl) {
    fasEl.textContent = `${reqObj.jenisFasilitas}${reqKodeSeri ? ` • Seri ${reqKodeSeri}` : ''} (${formatRupiah(reqObj.tarifSatuan)}/lembar)`;
  }
  if (jmlEl) {
    const bdl = toBendelLembar(reqObj.jumlahDiminta);
    jmlEl.textContent = `${formatNumber(reqObj.jumlahDiminta)} Lembar (${bdl.shortFormatted})`;
  }

  // Cari batch stok yang tersedia untuk fasilitas & kode seri ini
  const availableBatches = state.stocks
    .filter((s) => {
      const sameFac =
        (reqObj.facilityId && s.facilityId === reqObj.facilityId) ||
        normalizeFacilityName(s.jenisFasilitas) === normalizeFacilityName(reqObj.jenisFasilitas);
      if (!sameFac || Number(s.sisaStok) <= 0) return false;
      if (reqKodeSeri) {
        return normalizeKodeSeri(s.kodeHuruf) === reqKodeSeri;
      }
      return true;
    })
    .sort((a, b) => Number(a.angkaSisaMulai) - Number(b.angkaSisaMulai));

  stockSelect.innerHTML = '';
  if (availableBatches.length === 0) {
    stockSelect.innerHTML = `<option value="">${reqKodeSeri ? `Stok seri ${reqKodeSeri} kosong untuk fasilitas ini` : 'Stok kosong untuk fasilitas ini'}</option>`;
  } else {
    availableBatches.forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b.id;
      const startSeri = formatSingleSeri(b.kodeHuruf, b.angkaSisaMulai);
      const endSeri = formatSingleSeri(b.kodeHuruf, b.angkaSampai);
      const bTarif =
        b.tarifSatuan !== undefined && b.tarifSatuan !== null
          ? Number(b.tarifSatuan) || 0
          : Number(reqObj.tarifSatuan) || 0;
      opt.textContent = `${b.isReturBatch ? 'Pengembalian • ' : ''}${startSeri} – ${endSeri} (Sisa ${formatNumber(b.sisaStok)} Lembar • ${formatRupiah(bTarif)}/lembar)`;
      stockSelect.appendChild(opt);
    });
  }

  updateApproveRequestModalPreview();
  modal.classList.remove('hidden');
}

function updateApproveRequestModalPreview() {
  const reqId = document.getElementById('approve-req-id')?.value || '';
  const stockId = document.getElementById('approve-req-stock')?.value || '';
  const reqObj = state.requests.find((r) => r.id === reqId);
  const batch = state.stocks.find((s) => s.id === stockId);

  const seriEl = document.getElementById('approve-req-preview-seri');
  const nomEl = document.getElementById('approve-req-preview-nominal');
  const warnEl = document.getElementById('approve-req-preview-warning');
  const submitBtn = document.getElementById('btn-submit-approve-req');

  if (!reqObj || !batch) {
    if (seriEl) seriEl.textContent = '—';
    if (nomEl) nomEl.textContent = 'Rp 0';
    if (warnEl) {
      warnEl.textContent = 'Stok gudang untuk fasilitas ini tidak tersedia. Silakan daftarkan batch stok terlebih dahulu.';
      warnEl.classList.remove('hidden');
    }
    if (submitBtn) submitBtn.disabled = true;
    return;
  }

  const jml = Number(reqObj.jumlahDiminta) || 0;
  const sisa = Number(batch.sisaStok) || 0;
  const startNum = Number(batch.angkaSisaMulai) || 1;
  const endNum = startNum + jml - 1;
  const seriRange = formatSeriRange(batch.kodeHuruf, startNum, endNum);
  const unitTarif =
    batch.tarifSatuan !== undefined && batch.tarifSatuan !== null
      ? Number(batch.tarifSatuan) || 0
      : Number(reqObj.tarifSatuan) || 0;
  const nominal = jml * unitTarif;

  if (seriEl) seriEl.textContent = seriRange;
  if (nomEl) nomEl.textContent = formatRupiah(nominal);

  if (jml > sisa) {
    if (warnEl) {
      warnEl.textContent = `Sisa batch ini (${formatNumber(sisa)} lembar) kurang dari jumlah yang diminta (${formatNumber(jml)} lembar).`;
      warnEl.classList.remove('hidden');
    }
    if (submitBtn) submitBtn.disabled = true;
  } else {
    if (warnEl) warnEl.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleApproveRequestSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('menyetujui permintaan karcis')) return;

  const reqId = document.getElementById('approve-req-id')?.value || '';
  const stockId = document.getElementById('approve-req-stock')?.value || '';
  const reqObj = state.requests.find((r) => r.id === reqId);
  const batch = state.stocks.find((s) => s.id === stockId);

  if (!reqObj || !batch) return;

  const jml = Number(reqObj.jumlahDiminta) || 0;
  if (jml > Number(batch.sisaStok)) {
    showToast('error', 'Stok Tidak Mencukupi', 'Pilih batch stok lain yang memiliki sisa lembar mencukupi.');
    return;
  }

  const startNum = Number(batch.angkaSisaMulai);
  const endNum = startNum + jml - 1;
  const seriKeluar = formatSeriRange(batch.kodeHuruf, startNum, endNum);
  const tarif =
    batch.tarifSatuan !== undefined && batch.tarifSatuan !== null
      ? Number(batch.tarifSatuan) || 0
      : Number(reqObj.tarifSatuan) || 0;
  const totalNominal = jml * tarif;
  const penerimaStr = `${reqObj.namaPemohon}${reqObj.unitTugas ? ` (${reqObj.unitTugas})` : ''}`;

  try {
    if (state.mode === 'cloud') {
      await runTransaction(db, async (tx) => {
        const stockRef = doc(db, COL_STOCK, batch.id);
        const stockSnap = await tx.get(stockRef);
        if (!stockSnap.exists()) throw new Error('Batch stok tidak ditemukan.');
        const curStock = stockSnap.data();
        if (Number(curStock.sisaStok) < jml) {
          throw new Error('Sisa stok batch berubah dan tidak mencukupi.');
        }

        const sNum = Number(curStock.angkaSisaMulai);
        const eNum = sNum + jml - 1;
        const seriStr = formatSeriRange(curStock.kodeHuruf, sNum, eNum);

        tx.update(stockRef, {
          sisaStok: Number(curStock.sisaStok) - jml,
          angkaSisaMulai: eNum + 1
        });

        const distRef = doc(collection(db, COL_DISTRIBUSI));
        tx.set(distRef, {
          tahun: String(state.tahun),
          stockId: batch.id,
          facilityId: reqObj.facilityId,
          tanggal: reqObj.tanggalPermintaan || getTodayISO(),
          jenisFasilitas: reqObj.jenisFasilitas,
          tarifSatuan: tarif,
          penerima: penerimaStr,
          userUid: reqObj.userUid || '',
          userEmail: reqObj.userEmail || '',
          jumlahKeluar: jml,
          jumlahTerjual: 0,
          jumlahRetur: 0,
          totalNominal: 0,
          seriKeluar: seriStr,
          seriTerjual: '-',
          seriRetur: '-',
          statusSetoran: 'Belum Setor',
          catatan: reqObj.catatan || 'Permintaan Petugas Disetujui Admin',
          createdAt: serverTimestamp()
        });

        const reqRef = doc(db, COL_REQUESTS, reqObj.id);
        tx.update(reqRef, {
          statusPermintaan: 'Disetujui',
          seriDiberikan: seriStr,
          distribusiId: distRef.id,
          approvedBy: state.currentUser.email,
          approvedAt: serverTimestamp()
        });
      });
    } else {
      // Local Mode Atomic Update
      const stocks = readLocalArray(LS_STOCK_KEY);
      const sIdx = stocks.findIndex((s) => s.id === batch.id);
      if (sIdx === -1 || Number(stocks[sIdx].sisaStok) < jml) {
        throw new Error('Stok batch tidak mencukupi.');
      }

      stocks[sIdx].sisaStok = Number(stocks[sIdx].sisaStok) - jml;
      stocks[sIdx].angkaSisaMulai = endNum + 1;
      writeLocalArray(LS_STOCK_KEY, stocks);

      const newDistId = generateId('dist');
      const dists = readLocalArray(LS_DISTRIBUSI_KEY);
      dists.unshift({
        id: newDistId,
        tahun: String(state.tahun),
        stockId: batch.id,
        facilityId: reqObj.facilityId,
        tanggal: reqObj.tanggalPermintaan || getTodayISO(),
        jenisFasilitas: reqObj.jenisFasilitas,
        tarifSatuan: tarif,
        penerima: penerimaStr,
        userUid: reqObj.userUid || '',
        userEmail: reqObj.userEmail || '',
        jumlahKeluar: jml,
        jumlahTerjual: 0,
        jumlahRetur: 0,
        totalNominal: 0,
        seriKeluar,
        seriTerjual: '-',
        seriRetur: '-',
        statusSetoran: 'Belum Setor',
        catatan: reqObj.catatan || 'Permintaan Petugas Disetujui Admin',
        createdAt: new Date().toISOString()
      });
      writeLocalArray(LS_DISTRIBUSI_KEY, dists);

      const reqs = readLocalArray(LS_REQUESTS_KEY);
      const rIdx = reqs.findIndex((r) => r.id === reqObj.id);
      if (rIdx !== -1) {
        reqs[rIdx].statusPermintaan = 'Disetujui';
        reqs[rIdx].seriDiberikan = seriKeluar;
        reqs[rIdx].distribusiId = newDistId;
        reqs[rIdx].approvedBy = state.currentUser.email;
        reqs[rIdx].approvedAt = new Date().toISOString();
        writeLocalArray(LS_REQUESTS_KEY, reqs);
      }
      refreshLocalState();
    }

    await logActivity(
      'SETUJUI_PERMINTAAN',
      `Admin menyetujui permintaan ${reqObj.namaPemohon}: ${formatNumber(jml)} lembar ${reqObj.jenisFasilitas} (${seriKeluar}).`
    );

    document.getElementById('modal-approve-request')?.classList.add('hidden');
    showToast(
      'success',
      'Permintaan Disetujui & Seri Diterbitkan',
      `Seri ${seriKeluar} (${formatNumber(jml)} lembar) telah dialokasikan kepada ${reqObj.namaPemohon}.`
    );
  } catch (err) {
    safeDebugWarn('handleApproveRequestSubmit', err);
    showToast('error', 'Gagal Menyetujui Permintaan', getSafeErrorMessage(err, 'Terjadi kesalahan saat memproses persetujuan.'));
  }
}

async function handleApproveReturRequest(reqId) {
  if (!requireAdmin('menyetujui setoran & pengembalian karcis')) return;
  const reqObj = state.requests.find((r) => r.id === reqId);
  if (!reqObj || !isReturPengajuan(reqObj)) return;

  const isSetoran = isSetoranPengajuan(reqObj);

  if (isSetoran) {
    const distObj = state.distributions.find((d) => d.id === reqObj.distribusiId);
    if (!distObj) {
      showToast('error', 'Data Tidak Ditemukan', 'Batch distribusi asal untuk setoran ini tidak ditemukan.');
      return;
    }

    const usedReq = Math.max(0, Number(reqObj.jumlahDigunakan) || 0);
    const calcPreview = calculateSetoranBreakdown(distObj, usedReq);
    const sisaMsg =
      calcPreview.jumlahSisa > 0
        ? ` dan mengembalikan sisa ${formatNumber(calcPreview.jumlahSisa)} lembar (${calcPreview.seriSisa}) ke Stok Karcis`
        : ' (habis terpakai tanpa sisa)';

    const confirmed = await showConfirmModal({
      title: 'Setujui Setoran Karcis?',
      message: `Verifikasi setoran ${reqObj.namaPemohon}: ${formatNumber(calcPreview.jumlahTerjual)} lembar terpakai sebesar ${formatRupiah(
        calcPreview.totalNominal
      )}${sisaMsg}?`,
      confirmText: 'Ya, Setujui Setoran',
      variant: 'primary'
    });
    if (!confirmed) return;

    try {
      let finalCalc = calcPreview;
      if (state.mode === 'cloud') {
        await runTransaction(db, async (tx) => {
          const distRef = doc(db, COL_DISTRIBUSI, distObj.id);
          const distSnap = await tx.get(distRef);
          if (!distSnap.exists()) throw new Error('Data distribusi tidak ditemukan.');
          const curDist = distSnap.data();
          if (curDist.statusSetoran === 'Lunas Setor') {
            throw new Error('Batch distribusi ini sudah berstatus Lunas Setor.');
          }

          finalCalc = calculateSetoranBreakdown({ ...distObj, ...curDist }, usedReq);

          if (finalCalc.jumlahSisa > 0) {
            const kodeHuruf =
              finalCalc.kodeHuruf || suggestKodeFromFacilityName(curDist.jenisFasilitas || distObj.jenisFasilitas);
            const parentRef = curDist.stockId ? doc(db, COL_STOCK, curDist.stockId) : null;
            const parentSnap = parentRef ? await tx.get(parentRef) : null;

            if (
              parentSnap &&
              parentSnap.exists() &&
              finalCalc.returnEnd !== null &&
              finalCalc.returnEnd + 1 === Number(parentSnap.data().angkaSisaMulai)
            ) {
              const pData = parentSnap.data();
              tx.update(parentRef, {
                sisaStok: Number(pData.sisaStok) + finalCalc.jumlahSisa,
                angkaSisaMulai: finalCalc.returnStart
              });
            } else {
              const newReturStockRef = doc(collection(db, COL_STOCK));
              const fallbackStart = finalCalc.returnStart || 1;
              const fallbackEnd = finalCalc.returnEnd || fallbackStart + finalCalc.jumlahSisa - 1;
              tx.set(newReturStockRef, {
                tahun: String(state.tahun),
                facilityId: curDist.facilityId || distObj.facilityId,
                jenisFasilitas: curDist.jenisFasilitas || distObj.jenisFasilitas,
                tarifSatuan: Number(curDist.tarifSatuan ?? distObj.tarifSatuan) || 0,
                kodeHuruf,
                angkaMulai: fallbackStart,
                angkaSampai: fallbackEnd,
                totalAwal: finalCalc.jumlahSisa,
                sisaStok: finalCalc.jumlahSisa,
                angkaSisaMulai: fallbackStart,
                isReturBatch: true,
                tanggalMasuk: getTodayISO(),
                createdAt: serverTimestamp()
              });
            }
          }

          tx.update(distRef, {
            jumlahTerjual: finalCalc.jumlahTerjual,
            jumlahRetur: finalCalc.newTotalRetur,
            totalNominal: finalCalc.totalNominal,
            seriTerjual: finalCalc.seriTerjual,
            seriRetur: finalCalc.seriTotalRetur,
            statusSetoran: 'Lunas Setor',
            catatan: reqObj.catatan || curDist.catatan || ''
          });

          tx.update(doc(db, COL_REQUESTS, reqObj.id), {
            statusPermintaan: 'Disetujui',
            seriDiberikan: finalCalc.jumlahSisa > 0 ? finalCalc.seriSisa : finalCalc.seriTerjual,
            approvedBy: state.currentUser.email,
            approvedAt: serverTimestamp()
          });
        });
      } else {
        if (distObj.statusSetoran === 'Lunas Setor') {
          throw new Error('Batch distribusi ini sudah berstatus Lunas Setor.');
        }
        finalCalc = calculateSetoranBreakdown(distObj, usedReq);

        if (finalCalc.jumlahSisa > 0) {
          const kodeHuruf = finalCalc.kodeHuruf || suggestKodeFromFacilityName(distObj.jenisFasilitas);
          const stocks = readLocalArray(LS_STOCK_KEY);
          const pIdx = stocks.findIndex((s) => s.id === distObj.stockId);
          if (
            pIdx !== -1 &&
            finalCalc.returnEnd !== null &&
            finalCalc.returnEnd + 1 === Number(stocks[pIdx].angkaSisaMulai)
          ) {
            stocks[pIdx].sisaStok = Number(stocks[pIdx].sisaStok) + finalCalc.jumlahSisa;
            stocks[pIdx].angkaSisaMulai = finalCalc.returnStart;
          } else {
            const fallbackStart = finalCalc.returnStart || 1;
            const fallbackEnd = finalCalc.returnEnd || fallbackStart + finalCalc.jumlahSisa - 1;
            stocks.unshift({
              id: generateId('stk_ret'),
              tahun: String(state.tahun),
              facilityId: distObj.facilityId,
              jenisFasilitas: distObj.jenisFasilitas,
              tarifSatuan: Number(distObj.tarifSatuan) || 0,
              kodeHuruf,
              angkaMulai: fallbackStart,
              angkaSampai: fallbackEnd,
              totalAwal: finalCalc.jumlahSisa,
              sisaStok: finalCalc.jumlahSisa,
              angkaSisaMulai: fallbackStart,
              isReturBatch: true,
              tanggalMasuk: getTodayISO(),
              createdAt: new Date().toISOString()
            });
          }
          writeLocalArray(LS_STOCK_KEY, stocks);
        }

        const dists = readLocalArray(LS_DISTRIBUSI_KEY);
        const dIdx = dists.findIndex((d) => d.id === distObj.id);
        if (dIdx !== -1) {
          dists[dIdx].jumlahTerjual = finalCalc.jumlahTerjual;
          dists[dIdx].jumlahRetur = finalCalc.newTotalRetur;
          dists[dIdx].totalNominal = finalCalc.totalNominal;
          dists[dIdx].seriTerjual = finalCalc.seriTerjual;
          dists[dIdx].seriRetur = finalCalc.seriTotalRetur;
          dists[dIdx].statusSetoran = 'Lunas Setor';
          dists[dIdx].catatan = reqObj.catatan || dists[dIdx].catatan || '';
          writeLocalArray(LS_DISTRIBUSI_KEY, dists);
        }

        const reqs = readLocalArray(LS_REQUESTS_KEY);
        const rIdx = reqs.findIndex((r) => r.id === reqObj.id);
        if (rIdx !== -1) {
          reqs[rIdx].statusPermintaan = 'Disetujui';
          reqs[rIdx].seriDiberikan = finalCalc.jumlahSisa > 0 ? finalCalc.seriSisa : finalCalc.seriTerjual;
          reqs[rIdx].approvedBy = state.currentUser.email;
          reqs[rIdx].approvedAt = new Date().toISOString();
          writeLocalArray(LS_REQUESTS_KEY, reqs);
        }
        refreshLocalState();
      }

      await logActivity(
        'SETUJUI_SETORAN_KARCIS',
        `Admin menyetujui setoran ${reqObj.namaPemohon}: ${formatNumber(finalCalc.jumlahTerjual)} lbr (${formatRupiah(
          finalCalc.totalNominal
        )})${finalCalc.jumlahSisa > 0 ? ` dan mengembalikan sisa ${formatNumber(finalCalc.jumlahSisa)} lbr (${finalCalc.seriSisa}) ke stok.` : '.'}`
      );
      notifyCrossTabSync('all');
      showToast(
        'success',
        'Setoran Karcis Disetujui',
        `Setoran ${formatRupiah(finalCalc.totalNominal)} (${formatNumber(finalCalc.jumlahTerjual)} lbr) telah dicatat${
          finalCalc.jumlahSisa > 0 ? ` & sisa ${formatNumber(finalCalc.jumlahSisa)} lbr kembali ke stok.` : '.'
        }`
      );
    } catch (err) {
      safeDebugWarn('handleApproveSetoranRequest', err);
      showToast('error', 'Gagal Menyetujui Setoran', getSafeErrorMessage(err, 'Terjadi kesalahan saat memverifikasi setoran.'));
    }
    return;
  }

  const lembar = Number(reqObj.jumlahDiminta) || 0;
  if (lembar <= 0) return;

  const confirmed = await showConfirmModal({
    title: 'Setujui Pengembalian Karcis?',
    message: `Pengembalian ${formatNumber(lembar)} lembar karcis ${reqObj.jenisFasilitas} (${
      reqObj.seriReturDiajukan || '-'
    }) dari ${reqObj.namaPemohon} akan dikembalikan ke Stok Karcis.`,
    confirmText: 'Ya, Setujui Pengembalian',
    variant: 'primary'
  });
  if (!confirmed) return;

  try {
    let finalSeriRetur = reqObj.seriReturDiajukan || `${formatNumber(lembar)} Lembar`;

    if (reqObj.returMode === 'fac' || !reqObj.distribusiId) {
      const fac =
        state.facilities.find((f) => f.id === reqObj.facilityId) || {
          id: reqObj.facilityId || generateId('fac_ref'),
          namaFasilitas: reqObj.jenisFasilitas,
          tarifSatuan: Number(reqObj.tarifSatuan) || 0,
          kodeDefault: suggestKodeFromFacilityName(reqObj.jenisFasilitas)
        };
      const kodeHuruf = String(
        fac.kodeDefault || suggestKodeFromFacilityName(fac.namaFasilitas)
      ).toUpperCase();
      const sameFacStocks = state.stocks.filter(
        (s) =>
          s.facilityId === fac.id ||
          normalizeFacilityKey(s.jenisFasilitas) === normalizeFacilityKey(fac.namaFasilitas)
      );
      const maxEnd = sameFacStocks.reduce((mx, s) => Math.max(mx, Number(s.angkaSampai) || 0), 0);
      const returnStart = maxEnd + 1;
      const returnEnd = returnStart + lembar - 1;
      finalSeriRetur = formatSeriRange(kodeHuruf, returnStart, returnEnd);
      const penerimaStr = `${reqObj.namaPemohon}${reqObj.unitTugas ? ` (${reqObj.unitTugas})` : ''}`;
      const finalCatatan = reqObj.catatan || `Pengembalian ${lembar} lembar disetujui Admin`;

      if (state.mode === 'cloud') {
        const batch = writeBatch(db);
        const newStockRef = doc(collection(db, COL_STOCK));
        batch.set(newStockRef, {
          tahun: String(state.tahun),
          facilityId: fac.id,
          jenisFasilitas: fac.namaFasilitas,
          tarifSatuan: Number(fac.tarifSatuan) || 0,
          kodeHuruf,
          angkaMulai: returnStart,
          angkaSampai: returnEnd,
          totalAwal: lembar,
          sisaStok: lembar,
          angkaSisaMulai: returnStart,
          isReturBatch: true,
          tanggalMasuk: getTodayISO(),
          createdAt: serverTimestamp()
        });

        const newDistRef = doc(collection(db, COL_DISTRIBUSI));
        batch.set(newDistRef, {
          tahun: String(state.tahun),
          stockId: newStockRef.id,
          facilityId: fac.id,
          tanggal: reqObj.tanggalPermintaan || getTodayISO(),
          jenisFasilitas: fac.namaFasilitas,
          tarifSatuan: Number(fac.tarifSatuan) || 0,
          penerima: penerimaStr,
          userUid: reqObj.userUid || '',
          userEmail: reqObj.userEmail || '',
          jumlahKeluar: lembar,
          jumlahTerjual: 0,
          jumlahRetur: lembar,
          totalNominal: 0,
          seriKeluar: finalSeriRetur,
          seriTerjual: 'Habis Diretur (0 Terjual)',
          seriRetur: finalSeriRetur,
          statusSetoran: 'Lunas Setor',
          catatan: finalCatatan,
          createdAt: serverTimestamp()
        });

        batch.update(doc(db, COL_REQUESTS, reqObj.id), {
          statusPermintaan: 'Disetujui',
          seriDiberikan: finalSeriRetur,
          distribusiId: newDistRef.id,
          approvedBy: state.currentUser.email,
          approvedAt: serverTimestamp()
        });

        await batch.commit();
      } else {
        const newStockId = generateId('stk_ret');
        const stocks = readLocalArray(LS_STOCK_KEY);
        stocks.unshift({
          id: newStockId,
          tahun: String(state.tahun),
          facilityId: fac.id,
          jenisFasilitas: fac.namaFasilitas,
          tarifSatuan: Number(fac.tarifSatuan) || 0,
          kodeHuruf,
          angkaMulai: returnStart,
          angkaSampai: returnEnd,
          totalAwal: lembar,
          sisaStok: lembar,
          angkaSisaMulai: returnStart,
          isReturBatch: true,
          tanggalMasuk: getTodayISO(),
          createdAt: new Date().toISOString()
        });
        writeLocalArray(LS_STOCK_KEY, stocks);

        const newDistId = generateId('dist');
        const dists = readLocalArray(LS_DISTRIBUSI_KEY);
        dists.unshift({
          id: newDistId,
          tahun: String(state.tahun),
          stockId: newStockId,
          facilityId: fac.id,
          tanggal: reqObj.tanggalPermintaan || getTodayISO(),
          jenisFasilitas: fac.namaFasilitas,
          tarifSatuan: Number(fac.tarifSatuan) || 0,
          penerima: penerimaStr,
          userUid: reqObj.userUid || '',
          userEmail: reqObj.userEmail || '',
          jumlahKeluar: lembar,
          jumlahTerjual: 0,
          jumlahRetur: lembar,
          totalNominal: 0,
          seriKeluar: finalSeriRetur,
          seriTerjual: 'Habis Diretur (0 Terjual)',
          seriRetur: finalSeriRetur,
          statusSetoran: 'Lunas Setor',
          catatan: finalCatatan,
          createdAt: new Date().toISOString()
        });
        writeLocalArray(LS_DISTRIBUSI_KEY, dists);

        const reqs = readLocalArray(LS_REQUESTS_KEY);
        const rIdx = reqs.findIndex((r) => r.id === reqObj.id);
        if (rIdx !== -1) {
          reqs[rIdx].statusPermintaan = 'Disetujui';
          reqs[rIdx].seriDiberikan = finalSeriRetur;
          reqs[rIdx].distribusiId = newDistId;
          reqs[rIdx].approvedBy = state.currentUser.email;
          reqs[rIdx].approvedAt = new Date().toISOString();
          writeLocalArray(LS_REQUESTS_KEY, reqs);
        }
        refreshLocalState();
      }
    } else {
      const distObj = state.distributions.find((d) => d.id === reqObj.distribusiId);
      if (!distObj) {
        throw new Error('Batch distribusi asal tidak ditemukan.');
      }

      if (state.mode === 'cloud') {
        await runTransaction(db, async (tx) => {
          const distRef = doc(db, COL_DISTRIBUSI, distObj.id);
          const distSnap = await tx.get(distRef);
          if (!distSnap.exists()) throw new Error('Data distribusi tidak ditemukan.');
          const curDist = distSnap.data();

          const prevRetur = Number(curDist.jumlahRetur) || 0;
          const maxCanReturn = Math.max(0, (Number(curDist.jumlahKeluar) || 0) - prevRetur);
          if (lembar > maxCanReturn) {
            throw new Error(`Sisa karcis yang dapat diretur pada batch ini hanya ${maxCanReturn} lembar.`);
          }

          const newTotalRetur = prevRetur + lembar;
          const calc = calculateReturBreakdown({ ...distObj, ...curDist }, newTotalRetur);
          const parsed = parseSeriRange(curDist.seriKeluar || distObj.seriKeluar);
          const thisReturnStart = parsed ? parsed.end - newTotalRetur + 1 : 1;
          const thisReturnEnd = parsed ? parsed.end - prevRetur : lembar;
          const kodeHuruf = calc.kodeHuruf || suggestKodeFromFacilityName(curDist.jenisFasilitas || distObj.jenisFasilitas);
          finalSeriRetur = parsed
            ? formatSeriRange(kodeHuruf, thisReturnStart, thisReturnEnd)
            : `${formatNumber(lembar)} Lembar`;

          const parentRef = curDist.stockId ? doc(db, COL_STOCK, curDist.stockId) : null;
          const parentSnap = parentRef ? await tx.get(parentRef) : null;

          if (
            parentSnap &&
            parentSnap.exists() &&
            thisReturnEnd + 1 === Number(parentSnap.data().angkaSisaMulai)
          ) {
            const pData = parentSnap.data();
            tx.update(parentRef, {
              sisaStok: Number(pData.sisaStok) + lembar,
              angkaSisaMulai: thisReturnStart
            });
          } else {
            const newReturStockRef = doc(collection(db, COL_STOCK));
            tx.set(newReturStockRef, {
              tahun: String(state.tahun),
              facilityId: curDist.facilityId || distObj.facilityId,
              jenisFasilitas: curDist.jenisFasilitas || distObj.jenisFasilitas,
              tarifSatuan: Number(curDist.tarifSatuan ?? distObj.tarifSatuan) || 0,
              kodeHuruf,
              angkaMulai: thisReturnStart,
              angkaSampai: thisReturnEnd,
              totalAwal: lembar,
              sisaStok: lembar,
              angkaSisaMulai: thisReturnStart,
              isReturBatch: true,
              tanggalMasuk: getTodayISO(),
              createdAt: serverTimestamp()
            });
          }

          tx.update(distRef, {
            jumlahTerjual: calc.jumlahTerjual,
            jumlahRetur: calc.jumlahRetur,
            totalNominal: calc.totalNominal,
            seriTerjual: calc.seriTerjual,
            seriRetur: calc.seriRetur,
            catatan: reqObj.catatan || curDist.catatan || ''
          });

          tx.update(doc(db, COL_REQUESTS, reqObj.id), {
            statusPermintaan: 'Disetujui',
            seriDiberikan: finalSeriRetur,
            approvedBy: state.currentUser.email,
            approvedAt: serverTimestamp()
          });
        });
      } else {
        const prevRetur = Number(distObj.jumlahRetur) || 0;
        const maxCanReturn = Math.max(0, (Number(distObj.jumlahKeluar) || 0) - prevRetur);
        if (lembar > maxCanReturn) {
          throw new Error(`Sisa karcis yang dapat diretur pada batch ini hanya ${maxCanReturn} lembar.`);
        }
        const newTotalRetur = prevRetur + lembar;
        const calc = calculateReturBreakdown(distObj, newTotalRetur);
        const parsed = parseSeriRange(distObj.seriKeluar);
        const thisReturnStart = parsed ? parsed.end - newTotalRetur + 1 : 1;
        const thisReturnEnd = parsed ? parsed.end - prevRetur : lembar;
        const kodeHuruf = calc.kodeHuruf || suggestKodeFromFacilityName(distObj.jenisFasilitas);
        finalSeriRetur = parsed
          ? formatSeriRange(kodeHuruf, thisReturnStart, thisReturnEnd)
          : `${formatNumber(lembar)} Lembar`;

        const stocks = readLocalArray(LS_STOCK_KEY);
        const pIdx = stocks.findIndex((s) => s.id === distObj.stockId);
        if (pIdx !== -1 && thisReturnEnd + 1 === Number(stocks[pIdx].angkaSisaMulai)) {
          stocks[pIdx].sisaStok = Number(stocks[pIdx].sisaStok) + lembar;
          stocks[pIdx].angkaSisaMulai = thisReturnStart;
        } else {
          stocks.unshift({
            id: generateId('stk_ret'),
            tahun: String(state.tahun),
            facilityId: distObj.facilityId,
            jenisFasilitas: distObj.jenisFasilitas,
            tarifSatuan: Number(distObj.tarifSatuan) || 0,
            kodeHuruf,
            angkaMulai: thisReturnStart,
            angkaSampai: thisReturnEnd,
            totalAwal: lembar,
            sisaStok: lembar,
            angkaSisaMulai: thisReturnStart,
            isReturBatch: true,
            tanggalMasuk: getTodayISO(),
            createdAt: new Date().toISOString()
          });
        }
        writeLocalArray(LS_STOCK_KEY, stocks);

        const dists = readLocalArray(LS_DISTRIBUSI_KEY);
        const dIdx = dists.findIndex((d) => d.id === distObj.id);
        if (dIdx !== -1) {
          dists[dIdx].jumlahTerjual = calc.jumlahTerjual;
          dists[dIdx].jumlahRetur = calc.jumlahRetur;
          dists[dIdx].totalNominal = calc.totalNominal;
          dists[dIdx].seriTerjual = calc.seriTerjual;
          dists[dIdx].seriRetur = calc.seriRetur;
          dists[dIdx].catatan = reqObj.catatan || dists[dIdx].catatan || '';
          writeLocalArray(LS_DISTRIBUSI_KEY, dists);
        }

        const reqs = readLocalArray(LS_REQUESTS_KEY);
        const rIdx = reqs.findIndex((r) => r.id === reqObj.id);
        if (rIdx !== -1) {
          reqs[rIdx].statusPermintaan = 'Disetujui';
          reqs[rIdx].seriDiberikan = finalSeriRetur;
          reqs[rIdx].approvedBy = state.currentUser.email;
          reqs[rIdx].approvedAt = new Date().toISOString();
          writeLocalArray(LS_REQUESTS_KEY, reqs);
        }
        refreshLocalState();
      }
    }

    await logActivity(
      'SETUJUI_RETUR_KARCIS',
      `Admin menyetujui pengembalian ${formatNumber(lembar)} lembar karcis ${reqObj.jenisFasilitas} (${finalSeriRetur}) dari ${reqObj.namaPemohon}.`
    );
    notifyCrossTabSync('all');
    showToast(
      'success',
      'Pengembalian Karcis Disetujui',
      `${formatNumber(lembar)} lembar (${finalSeriRetur}) dari ${reqObj.namaPemohon} telah masuk kembali ke stok gudang.`
    );
  } catch (err) {
    safeDebugWarn('handleApproveReturRequest', err);
    showToast('error', 'Gagal Menyetujui Pengembalian', getSafeErrorMessage(err, 'Terjadi kesalahan saat memproses pengembalian.'));
  }
}

function openRejectRequestModal(reqId) {
  if (!requireAdmin('menolak pengajuan karcis')) return;
  const reqObj = state.requests.find((r) => r.id === reqId);
  if (!reqObj) return;

  const modal = document.getElementById('modal-reject-request');
  const titleEl = document.getElementById('modal-reject-title');
  const idInput = document.getElementById('reject-req-id');
  const reasonInput = document.getElementById('reject-req-reason');

  if (!modal || !idInput || !reasonInput) return;
  const isSetoran = isSetoranPengajuan(reqObj);
  if (titleEl) {
    titleEl.textContent = isSetoran
      ? 'Tolak Ajuan Setoran Karcis'
      : isReturPengajuan(reqObj)
      ? 'Tolak Ajuan Pengembalian Karcis'
      : 'Tolak Ajuan Karcis Baru';
  }
  idInput.value = reqObj.id;
  reasonInput.value = '';
  modal.classList.remove('hidden');
}

async function handleRejectRequestSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('menolak pengajuan karcis')) return;

  const reqId = document.getElementById('reject-req-id')?.value || '';
  const reason = sanitizePlainText(document.getElementById('reject-req-reason')?.value || '', { maxLen: 250 });
  const reqObj = state.requests.find((r) => r.id === reqId);

  if (!reqObj) return;
  if (!reason) {
    showToast('warning', 'Alasan Wajib Diisi', 'Masukkan alasan penolakan pengajuan.');
    return;
  }

  const isSetoran = isSetoranPengajuan(reqObj);
  const isRetur = isReturPengajuan(reqObj);

  try {
    if (state.mode === 'cloud') {
      await updateDoc(doc(db, COL_REQUESTS, reqObj.id), {
        statusPermintaan: 'Ditolak',
        alasanPenolakan: reason,
        rejectedBy: state.currentUser.email,
        rejectedAt: serverTimestamp()
      });
    } else {
      const reqs = readLocalArray(LS_REQUESTS_KEY);
      const rIdx = reqs.findIndex((r) => r.id === reqObj.id);
      if (rIdx !== -1) {
        reqs[rIdx].statusPermintaan = 'Ditolak';
        reqs[rIdx].alasanPenolakan = reason;
        reqs[rIdx].rejectedBy = state.currentUser.email;
        reqs[rIdx].rejectedAt = new Date().toISOString();
        writeLocalArray(LS_REQUESTS_KEY, reqs);
      }
      refreshLocalState();
    }

    await logActivity(
      isRetur ? 'TOLAK_RETUR_KARCIS' : 'TOLAK_PERMINTAAN',
      `Admin menolak ${isSetoran ? 'ajuan setoran' : isRetur ? 'ajuan pengembalian' : 'permintaan'} karcis ${reqObj.namaPemohon} (${reqObj.jenisFasilitas}). Alasan: ${reason}`
    );
    notifyCrossTabSync('requests');

    document.getElementById('modal-reject-request')?.classList.add('hidden');
    showToast(
      'warning',
      isSetoran ? 'Setoran Ditolak' : isRetur ? 'Pengembalian Ditolak' : 'Permintaan Ditolak',
      `Pengajuan dari ${reqObj.namaPemohon} telah ditolak.`
    );
  } catch (err) {
    safeDebugWarn('handleRejectRequestSubmit', err);
    showToast('error', 'Gagal Menolak Pengajuan', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
  }
}

/* ==========================================================================
   13. VIEW 2: DISTRIBUSI LANGSUNG ADMIN & REKONSILIASI / PENGEMBALIAN SISA SERI
   ========================================================================== */

function populateDistStockSelect() {
  const facSelect = document.getElementById('dist-facility');
  const stockSelect = document.getElementById('dist-stock');
  if (!facSelect || !stockSelect) return;

  const facilityId = facSelect.value;
  const prevStockId = stockSelect.value;

  if (!facilityId) {
    stockSelect.innerHTML = '<option value="">Pilih fasilitas dulu...</option>';
    renderDistribusiLivePreview();
    return;
  }

  const available = state.stocks
    .filter((s) => s.facilityId === facilityId && Number(s.sisaStok) > 0)
    .sort((a, b) => Number(a.angkaSisaMulai) - Number(b.angkaSisaMulai));

  if (available.length === 0) {
    stockSelect.innerHTML = '<option value="">Stok kosong untuk fasilitas ini</option>';
    renderDistribusiLivePreview();
    return;
  }

  const facSelected = state.facilities.find((f) => f.id === facilityId);
  stockSelect.innerHTML = '';
  available.forEach((b) => {
    const opt = document.createElement('option');
    opt.value = b.id;
    const sStart = formatSingleSeri(b.kodeHuruf, b.angkaSisaMulai);
    const sEnd = formatSingleSeri(b.kodeHuruf, b.angkaSampai);
    const bTarif =
      b.tarifSatuan !== undefined && b.tarifSatuan !== null
        ? Number(b.tarifSatuan) || 0
        : facSelected
          ? Number(facSelected.tarifSatuan) || 0
          : 0;
    opt.textContent = `${b.isReturBatch ? 'Retur • ' : ''}${sStart} – ${sEnd} (Sisa ${formatNumber(b.sisaStok)} Lbr • ${formatRupiah(bTarif)}/lbr)`;
    stockSelect.appendChild(opt);
  });

  if (prevStockId && available.some((s) => s.id === prevStockId)) {
    stockSelect.value = prevStockId;
  }

  renderDistribusiLivePreview();
}

function renderDistribusiLivePreview() {
  const facId = document.getElementById('dist-facility')?.value || '';
  const stockId = document.getElementById('dist-stock')?.value || '';
  const jumlah = parseInt(document.getElementById('dist-jumlah')?.value || '0', 10) || 0;

  const badgeEl = document.getElementById('preview-dist-badge');
  const seriEl = document.getElementById('preview-dist-seri');
  const bendelEl = document.getElementById('preview-dist-bendel');
  const tarifEl = document.getElementById('preview-dist-tarif');
  const nominalEl = document.getElementById('preview-dist-nominal');
  const warnEl = document.getElementById('preview-dist-warning');
  const sisaBatchEl = document.getElementById('preview-dist-sisabatch');
  const submitBtn = document.getElementById('btn-submit-distribusi');

  const fac = state.facilities.find((f) => f.id === facId);
  const stock = state.stocks.find((s) => s.id === stockId);
  const tarif =
    stock && stock.tarifSatuan !== undefined && stock.tarifSatuan !== null
      ? Number(stock.tarifSatuan) || 0
      : fac
        ? Number(fac.tarifSatuan) || 0
        : 0;

  if (tarifEl) tarifEl.textContent = formatRupiah(tarif);

  if (!stock || jumlah <= 0) {
    if (badgeEl) {
      badgeEl.textContent = 'Siap input';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-white text-slate-600 border border-slate-200 font-medium';
    }
    if (seriEl) seriEl.textContent = '—';
    if (bendelEl) bendelEl.textContent = '0 Bendel + 0 Lbr';
    if (nominalEl) nominalEl.textContent = 'Rp 0';
    if (warnEl) warnEl.classList.add('hidden');
    if (sisaBatchEl) sisaBatchEl.textContent = stock ? `${formatNumber(stock.sisaStok)} Lembar` : '—';
    if (submitBtn) submitBtn.disabled = false;
    return;
  }

  const sisa = Number(stock.sisaStok) || 0;
  const startNum = Number(stock.angkaSisaMulai) || 1;
  const endNum = startNum + jumlah - 1;
  const seriRange = formatSeriRange(stock.kodeHuruf, startNum, endNum);
  const bdl = toBendelLembar(jumlah);
  const nominal = jumlah * tarif;

  if (seriEl) seriEl.textContent = seriRange;
  if (bendelEl) bendelEl.textContent = bdl.shortFormatted;
  if (nominalEl) nominalEl.textContent = formatRupiah(nominal);

  if (jumlah > sisa) {
    if (badgeEl) {
      badgeEl.textContent = 'Stok kurang';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200 font-medium';
    }
    if (warnEl) {
      warnEl.textContent = `Jumlah keluar (${formatNumber(jumlah)} lbr) melebihi sisa stok (${formatNumber(sisa)} lbr).`;
      warnEl.classList.remove('hidden');
    }
    if (sisaBatchEl) sisaBatchEl.textContent = 'Tidak Cukup';
    if (submitBtn) submitBtn.disabled = true;
  } else {
    if (badgeEl) {
      badgeEl.textContent = 'Siap simpan';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 border border-emerald-200 font-medium';
    }
    if (warnEl) warnEl.classList.add('hidden');
    const afterSisa = sisa - jumlah;
    const afterBdl = toBendelLembar(afterSisa);
    if (sisaBatchEl) sisaBatchEl.textContent = `${formatNumber(afterSisa)} Lbr (${afterBdl.shortFormatted})`;
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function handleDistribusiSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('mengeluarkan distribusi karcis')) return;

  const tanggal = sanitizePlainText(document.getElementById('dist-tanggal')?.value || getTodayISO(), { maxLen: 20 });
  const penerima = sanitizePlainText(document.getElementById('dist-penerima')?.value || '', { maxLen: 120 });
  const facilityId = document.getElementById('dist-facility')?.value || '';
  const stockId = document.getElementById('dist-stock')?.value || '';
  const jumlahKeluar = sanitizePositiveInt(document.getElementById('dist-jumlah')?.value || '0', { min: 1, max: 1000000 });
  const rawStatus = document.getElementById('dist-status')?.value || 'Belum Setor';
  const statusSetoran = rawStatus === 'Lunas Setor' ? 'Lunas Setor' : 'Belum Setor';
  const catatan = sanitizePlainText(document.getElementById('dist-catatan')?.value || '', { maxLen: 250 });

  if (!penerima) {
    showToast('warning', 'Nama Petugas Wajib Diisi', 'Masukkan nama petugas penerima karcis.');
    return;
  }
  if (!facilityId || !stockId) {
    showToast('warning', 'Pilih Fasilitas & Batch Stok', 'Pilih jenis fasilitas dan batch stok gudang.');
    return;
  }
  if (!jumlahKeluar) {
    showToast('warning', 'Jumlah Keluar Tidak Valid', 'Masukkan jumlah lembar karcis minimal 1 lembar.');
    return;
  }

  const stock = state.stocks.find((s) => s.id === stockId);
  const fac = state.facilities.find((f) => f.id === facilityId);
  if (!stock) {
    showToast('error', 'Batch Stok Tidak Ditemukan', 'Pilih batch stok yang masih tersedia.');
    return;
  }
  if (jumlahKeluar > Number(stock.sisaStok)) {
    showToast('error', 'Stok Tidak Mencukupi', `Sisa batch hanya ${formatNumber(stock.sisaStok)} lembar.`);
    return;
  }

  const startNum = Number(stock.angkaSisaMulai);
  const endNum = startNum + jumlahKeluar - 1;
  const seriKeluar = formatSeriRange(stock.kodeHuruf, startNum, endNum);
  const tarifSatuan =
    stock.tarifSatuan !== undefined && stock.tarifSatuan !== null
      ? Number(stock.tarifSatuan) || 0
      : fac
        ? Number(fac.tarifSatuan) || 0
        : 0;
  const totalNominal = jumlahKeluar * tarifSatuan;

  // Cocokkan apakah nama penerima sesuai dengan salah satu akun user terdaftar
  const matchedUser = state.users.find(
    (u) =>
      String(u.nama || '').toLowerCase() === penerima.toLowerCase() ||
      penerima.toLowerCase().includes(String(u.nama || '').toLowerCase())
  );

  try {
    if (state.mode === 'cloud') {
      await runTransaction(db, async (tx) => {
        const stockRef = doc(db, COL_STOCK, stock.id);
        const snap = await tx.get(stockRef);
        if (!snap.exists()) throw new Error('Batch stok tidak ditemukan di database.');
        const sData = snap.data();
        if (Number(sData.sisaStok) < jumlahKeluar) {
          throw new Error('Sisa stok tidak mencukupi.');
        }

        const sStart = Number(sData.angkaSisaMulai);
        const sEnd = sStart + jumlahKeluar - 1;
        const seriStr = formatSeriRange(sData.kodeHuruf, sStart, sEnd);

        tx.update(stockRef, {
          sisaStok: Number(sData.sisaStok) - jumlahKeluar,
          angkaSisaMulai: sEnd + 1
        });

        const distRef = doc(collection(db, COL_DISTRIBUSI));
        const isImmediateLunas = statusSetoran === 'Lunas Setor';
        tx.set(distRef, {
          tahun: String(state.tahun),
          stockId: stock.id,
          facilityId: stock.facilityId,
          tanggal,
          jenisFasilitas: fac ? fac.namaFasilitas : stock.jenisFasilitas,
          tarifSatuan,
          penerima,
          userUid: matchedUser ? matchedUser.uid || matchedUser.id : '',
          userEmail: matchedUser ? matchedUser.email : '',
          jumlahKeluar,
          jumlahTerjual: isImmediateLunas ? jumlahKeluar : 0,
          jumlahRetur: 0,
          totalNominal: isImmediateLunas ? totalNominal : 0,
          seriKeluar: seriStr,
          seriTerjual: isImmediateLunas ? seriStr : '-',
          seriRetur: '-',
          statusSetoran,
          catatan,
          createdAt: serverTimestamp()
        });
      });
    } else {
      const stocks = readLocalArray(LS_STOCK_KEY);
      const sIdx = stocks.findIndex((s) => s.id === stock.id);
      if (sIdx === -1 || Number(stocks[sIdx].sisaStok) < jumlahKeluar) {
        throw new Error('Stok batch tidak mencukupi.');
      }
      stocks[sIdx].sisaStok = Number(stocks[sIdx].sisaStok) - jumlahKeluar;
      stocks[sIdx].angkaSisaMulai = endNum + 1;
      writeLocalArray(LS_STOCK_KEY, stocks);

      const dists = readLocalArray(LS_DISTRIBUSI_KEY);
      const isImmediateLunas = statusSetoran === 'Lunas Setor';
      dists.unshift({
        id: generateId('dist'),
        tahun: String(state.tahun),
        stockId: stock.id,
        facilityId: stock.facilityId,
        tanggal,
        jenisFasilitas: fac ? fac.namaFasilitas : stock.jenisFasilitas,
        tarifSatuan,
        penerima,
        userUid: matchedUser ? matchedUser.uid || matchedUser.id : '',
        userEmail: matchedUser ? matchedUser.email : '',
        jumlahKeluar,
        jumlahTerjual: isImmediateLunas ? jumlahKeluar : 0,
        jumlahRetur: 0,
        totalNominal: isImmediateLunas ? totalNominal : 0,
        seriKeluar,
        seriTerjual: isImmediateLunas ? seriKeluar : '-',
        seriRetur: '-',
        statusSetoran,
        catatan,
        createdAt: new Date().toISOString()
      });
      writeLocalArray(LS_DISTRIBUSI_KEY, dists);
      refreshLocalState();
    }

    await logActivity(
      'DISTRIBUSI_KARCIS',
      `Pengeluaran ${formatNumber(jumlahKeluar)} lembar ${fac ? fac.namaFasilitas : stock.jenisFasilitas} (${seriKeluar}) kepada ${penerima}.`
    );

    const form = document.getElementById('form-distribusi');
    if (form) form.reset();
    const dateInput = document.getElementById('dist-tanggal');
    if (dateInput) dateInput.value = getTodayISO();
    populateDistStockSelect();

    showToast(
      'success',
      'Karcis Berhasil Dikeluarkan',
      `Seri ${seriKeluar} (${formatNumber(jumlahKeluar)} lembar) telah diserahkan kepada ${penerima}.`
    );
  } catch (err) {
    safeDebugWarn('handleDistribusiSubmit', err);
    showToast('error', 'Gagal Mengeluarkan Karcis', getSafeErrorMessage(err, 'Terjadi kesalahan saat menyimpan distribusi.'));
  }
}

function renderDistribusiTable() {
  const tbody = document.getElementById('dist-table-body');
  const mobileCards = document.getElementById('dist-mobile-cards');
  const pageInfo = document.getElementById('dist-pagination-info');
  const pageControls = document.getElementById('dist-pagination-controls');

  if (!tbody || !mobileCards) return;

  const { search, facilityId, status, periodMode, month, page, perPage } = state.filters.dist;
  const isMonthly = periodMode !== 'YEAR';
  const targetMonth = month || String(new Date().getMonth() + 1).padStart(2, '0');
  const q = search.trim().toLowerCase();

  const subtitleEl = document.getElementById('dist-period-subtitle');
  const monthSel = document.getElementById('filter-dist-month');
  const btnMonth = document.getElementById('btn-dist-mode-month');
  const btnYear = document.getElementById('btn-dist-mode-year');
  if (subtitleEl) {
    subtitleEl.textContent = isMonthly
      ? `Menampilkan Bulan ${getMonthNameId(targetMonth)} ${state.tahun}`
      : `Menampilkan 1 Tahun Penuh • TA ${state.tahun}`;
  }
  if (monthSel) {
    monthSel.value = targetMonth;
    monthSel.classList.toggle('hidden', !isMonthly);
  }
  if (btnMonth && btnYear) {
    btnMonth.className = isMonthly
      ? 'px-2.5 py-1 rounded-lg bg-white text-slate-900 shadow-2xs transition'
      : 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 transition';
    btnYear.className = !isMonthly
      ? 'px-2.5 py-1 rounded-lg bg-white text-slate-900 shadow-2xs transition'
      : 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 transition';
  }

  const filtered = state.distributions.filter((d) => {
    if (isMonthly) {
      const dMonth = String(d.tanggal || '').slice(5, 7);
      if (dMonth !== targetMonth) return false;
    }
    if (facilityId !== 'ALL' && d.facilityId !== facilityId) return false;
    if (status !== 'ALL' && d.statusSetoran !== status) return false;
    if (!q) return true;
    return (
      String(d.penerima || '').toLowerCase().includes(q) ||
      String(d.jenisFasilitas || '').toLowerCase().includes(q) ||
      String(d.seriKeluar || '').toLowerCase().includes(q) ||
      String(d.seriTerjual || '').toLowerCase().includes(q) ||
      String(d.seriRetur || '').toLowerCase().includes(q) ||
      String(d.catatan || '').toLowerCase().includes(q)
    );
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  state.filters.dist.page = currentPage;

  const startIdx = (currentPage - 1) * perPage;
  const pageItems = filtered.slice(startIdx, startIdx + perPage);

  if (pageInfo) {
    pageInfo.textContent =
      totalItems === 0
        ? 'Menampilkan 0 dari 0 transaksi'
        : `Menampilkan ${startIdx + 1}–${Math.min(startIdx + perPage, totalItems)} dari ${totalItems} transaksi`;
  }

  renderPaginationControls(pageControls, currentPage, totalPages, (newPage) => {
    state.filters.dist.page = newPage;
    renderDistribusiTable();
  });

  if (pageItems.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" class="py-10 text-center text-slate-400">Tidak ada riwayat distribusi karcis yang sesuai filter.</td>
      </tr>
    `;
    mobileCards.innerHTML = `<div class="py-8 text-center text-slate-400 text-xs">Tidak ada riwayat distribusi.</div>`;
    return;
  }

  tbody.innerHTML = pageItems
    .map((d) => {
      const bdlKeluar = toBendelLembar(d.jumlahKeluar);
      const isLunas = d.statusSetoran === 'Lunas Setor';
      const hasRetur = (Number(d.jumlahRetur) || 0) > 0;

      const statusBadge = isLunas
        ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">Lunas Setor</span>'
        : '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">Belum Setor</span>';

      return `
        <tr class="hover:bg-slate-50/80 transition">
          <td class="py-3 px-3.5 whitespace-nowrap font-medium text-slate-700">${formatDateShort(d.tanggal)}</td>
          <td class="py-3 px-3.5">
            <p class="font-semibold text-slate-900">${escapeHtml(d.penerima)}</p>
            ${d.catatan ? `<p class="text-[11px] text-slate-500 truncate max-w-[200px]">${escapeHtml(d.catatan)}</p>` : ''}
          </td>
          <td class="py-3 px-3.5">
            <p class="font-medium text-slate-800">${escapeHtml(d.jenisFasilitas)}</p>
            <p class="text-[11px] text-slate-500">${formatRupiah(d.tarifSatuan)} / lbr</p>
          </td>
          <td class="py-3 px-3.5">
            <span class="px-2 py-0.5 rounded-md bg-blue-50 text-blue-800 border border-blue-200 font-mono-seri font-semibold text-xs">${escapeHtml(d.seriKeluar)}</span>
            <p class="text-[11px] text-slate-500 mt-0.5">${formatNumber(d.jumlahKeluar)} Lbr (${bdlKeluar.shortFormatted})</p>
          </td>
          <td class="py-3 px-3.5">
            <p class="text-xs font-mono-seri ${isLunas ? 'text-emerald-700' : 'text-slate-400'} font-medium">Pakai: ${escapeHtml(isLunas ? d.seriTerjual || '-' : 'Belum disetorkan')} (${formatNumber(isLunas ? d.jumlahTerjual : 0)})</p>
            <p class="text-[11px] font-mono-seri ${hasRetur ? 'text-amber-700 font-medium' : 'text-slate-400'}">Retur: ${escapeHtml(d.seriRetur || '-')} (${formatNumber(d.jumlahRetur || 0)})</p>
          </td>
          <td class="py-3 px-3.5 text-right font-bold text-emerald-700 tabular-nums">${formatRupiah(isLunas ? d.totalNominal : 0)}</td>
          <td class="py-3 px-3.5 text-center">${statusBadge}</td>
          <td class="py-3 px-3.5 text-right whitespace-nowrap">
            <div class="inline-flex items-center gap-1.5">
              <button type="button" data-open-retur="${escapeHtml(d.id)}" class="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-semibold transition">
                Retur / Setor
              </button>
              <button type="button" data-delete-dist="${escapeHtml(d.id)}" title="Hapus Transaksi" class="p-1.5 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition">
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  mobileCards.innerHTML = pageItems
    .map((d) => {
      const isLunas = d.statusSetoran === 'Lunas Setor';
      return `
      <div class="rounded-xl border border-slate-200 p-4 space-y-2.5 bg-white">
        <div class="flex items-start justify-between gap-2">
          <div>
            <p class="font-semibold text-slate-900 text-sm">${escapeHtml(d.penerima)}</p>
            <p class="text-xs text-slate-500">${formatDateShort(d.tanggal)} • ${escapeHtml(d.jenisFasilitas)}</p>
          </div>
          <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold ${
            isLunas
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-amber-50 text-amber-800 border border-amber-200'
          }">${escapeHtml(d.statusSetoran)}</span>
        </div>
        <div class="rounded-lg bg-slate-50 p-2.5 text-xs font-mono-seri space-y-1">
          <p>Keluar: <strong class="text-blue-700">${escapeHtml(d.seriKeluar)}</strong> (${formatNumber(d.jumlahKeluar)} Lbr)</p>
          <p>Terpakai: <strong class="text-emerald-700">${escapeHtml(isLunas ? d.seriTerjual || '-' : 'Belum disetorkan')}</strong> (${formatNumber(isLunas ? d.jumlahTerjual : 0)} Lbr)</p>
          <p>Retur: <strong class="text-amber-700">${escapeHtml(d.seriRetur || '-')}</strong> (${formatNumber(d.jumlahRetur || 0)} Lbr)</p>
        </div>
        <div class="flex items-center justify-between pt-2 border-t border-slate-100">
          <span class="font-bold text-emerald-700 text-sm">${formatRupiah(isLunas ? d.totalNominal : 0)}</span>
          <div class="flex items-center gap-1.5">
            <button type="button" data-open-retur="${escapeHtml(d.id)}" class="px-3 py-1.5 rounded-lg bg-blue-700 text-white text-xs font-semibold">Retur / Setor</button>
            <button type="button" data-delete-dist="${escapeHtml(d.id)}" class="px-2.5 py-1.5 rounded-lg bg-rose-50 text-rose-700 text-xs font-semibold">Hapus</button>
          </div>
        </div>
      </div>
    `;
    })
    .join('');
}

async function handleDeleteDistribusi(distId) {
  if (!requireAdmin('menghapus riwayat distribusi')) return;
  const distObj = state.distributions.find((d) => d.id === distId);
  if (!distObj) return;

  const confirmed = await showConfirmModal({
    title: 'Hapus Transaksi Distribusi Ini?',
    message: `Transaksi distribusi "${distObj.seriKeluar}" atas nama ${distObj.penerima} (${formatRupiah(distObj.totalNominal)}) akan dihapus dari log distribusi.`,
    confirmText: 'Ya, Hapus Transaksi',
    variant: 'danger'
  });
  if (!confirmed) return;

  try {
    if (state.mode === 'cloud') {
      await deleteDoc(doc(db, COL_DISTRIBUSI, distId));
    } else {
      const dists = readLocalArray(LS_DISTRIBUSI_KEY).filter((d) => d.id !== distId);
      writeLocalArray(LS_DISTRIBUSI_KEY, dists);
      refreshLocalState();
    }

    await logActivity(
      'HAPUS_DISTRIBUSI',
      `Admin menghapus transaksi distribusi ${distObj.seriKeluar} (${distObj.penerima}).`
    );
    showToast('info', 'Transaksi Dihapus', `Data distribusi ${distObj.seriKeluar} telah dihapus.`);
  } catch (err) {
    safeDebugWarn('handleDeleteDistribusi', err);
    showToast('error', 'Gagal Menghapus', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
  }
}

/* ==========================================================================
   14. MODAL REKONSILIASI & PENGEMBALIAN SISA NOMOR SERI (ADMIN & USER)
   ========================================================================== */

function openReturModal(distId) {
  const distObj = state.distributions.find((d) => d.id === distId);
  if (!distObj) return;

  const isAdmin = state.currentUser?.role === 'admin';
  const prevRetur = Number(distObj.jumlahRetur) || 0;
  const fullyReturned = prevRetur >= (Number(distObj.jumlahKeluar) || 0);
  const isPendingSetoran = !isAdmin && hasPendingSetoranForDist(distObj.id);
  const isLockedForPetugas = !isAdmin && (fullyReturned || distObj.statusSetoran === 'Lunas Setor' || isPendingSetoran);

  if (!isAdmin && !isLockedForPetugas) {
    const batchSelect = document.getElementById('user-retur-batch');
    const jmlDirect = document.getElementById('user-retur-jumlah-input');
    const formDirect = document.getElementById('form-user-retur-direct');
    if (batchSelect) {
      batchSelect.value = `dist:${distObj.id}`;
      updateUserDirectReturPreview();
    }
    if (formDirect && typeof formDirect.scrollIntoView === 'function') {
      formDirect.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (jmlDirect) {
      setTimeout(() => jmlDirect.focus(), 200);
    }
    return;
  }

  const modal = document.getElementById('modal-retur');
  const titleEl = document.getElementById('modal-retur-title');
  const idInput = document.getElementById('retur-dist-id');
  const infoPenerima = document.getElementById('retur-info-penerima');
  const infoFasilitas = document.getElementById('retur-info-fasilitas');
  const infoSeriKeluar = document.getElementById('retur-info-serikeluar');
  const infoJmlKeluar = document.getElementById('retur-info-jmlkeluar');
  const bannerProcessed = document.getElementById('retur-already-processed-banner');
  const jmlInput = document.getElementById('retur-jumlah');
  const statusSelect = document.getElementById('retur-status');
  const statusWrapper = document.getElementById('retur-status-wrapper');
  const catatanInput = document.getElementById('retur-catatan');
  const submitBtn = document.getElementById('btn-submit-retur');

  if (!modal || !idInput || !jmlInput || !statusSelect) return;

  idInput.value = distObj.id;
  if (titleEl) {
    titleEl.textContent = isAdmin
      ? 'Rekonsiliasi Setoran & Pengembalian Sisa Seri (Admin)'
      : 'Pengembalian Sisa Karcis Sesuai Nomor Seri (Petugas)';
  }
  if (infoPenerima) infoPenerima.textContent = distObj.penerima;
  if (infoFasilitas) infoFasilitas.textContent = `${distObj.jenisFasilitas} (${formatRupiah(distObj.tarifSatuan)} / lbr)`;
  if (infoSeriKeluar) infoSeriKeluar.textContent = distObj.seriKeluar;
  if (infoJmlKeluar) infoJmlKeluar.textContent = `${formatNumber(distObj.jumlahKeluar)} Lembar`;

  jmlInput.min = String(prevRetur);
  jmlInput.max = String(distObj.jumlahKeluar);
  jmlInput.value = String(prevRetur);
  jmlInput.disabled = isLockedForPetugas;

  if (bannerProcessed) {
    if (prevRetur > 0) bannerProcessed.classList.remove('hidden');
    else bannerProcessed.classList.add('hidden');
  }

  statusSelect.value = distObj.statusSetoran || 'Belum Setor';
  // User biasa tidak dapat mengubah status Lunas Setor sendiri (hanya Admin)
  if (!isAdmin) {
    statusSelect.disabled = true;
    if (statusWrapper) statusWrapper.classList.add('opacity-70');
  } else {
    statusSelect.disabled = false;
    if (statusWrapper) statusWrapper.classList.remove('opacity-70');
  }

  if (catatanInput) catatanInput.value = distObj.catatan || '';

  // Jika user biasa membuka transaksi yang sudah lunas atau habis diretur, kunci tombol submit
  if (submitBtn) {
    if (isLockedForPetugas) {
      submitBtn.classList.add('hidden');
    } else {
      submitBtn.classList.remove('hidden');
    }
  }

  updateReturModalPreview();
  modal.classList.remove('hidden');
}

export function calculateReturBreakdown(distObj, jumlahReturInput) {
  const jumlahKeluar = Number(distObj.jumlahKeluar) || 0;
  const jumlahRetur = Math.max(0, Math.min(jumlahKeluar, Math.floor(Number(jumlahReturInput) || 0)));
  const jumlahTerjual = jumlahKeluar - jumlahRetur;
  const tarif = Number(distObj.tarifSatuan) || 0;
  const totalNominal = jumlahTerjual * tarif;

  const parsed = parseSeriRange(distObj.seriKeluar);
  if (!parsed) {
    return {
      jumlahKeluar,
      jumlahRetur,
      jumlahTerjual,
      totalNominal,
      seriTerjual: jumlahTerjual > 0 ? distObj.seriKeluar : 'Habis Diretur (0 Terjual)',
      seriRetur: jumlahRetur > 0 ? `${jumlahRetur} Lembar` : '-',
      returnStart: null,
      returnEnd: null,
      kodeHuruf: ''
    };
  }

  const { kodeHuruf, start, end } = parsed;
  let seriTerjual = 'Habis Diretur (0 Terjual)';
  if (jumlahTerjual > 0) {
    const soldEnd = start + jumlahTerjual - 1;
    seriTerjual = formatSeriRange(kodeHuruf, start, soldEnd);
  }

  let seriRetur = '-';
  let returnStart = null;
  let returnEnd = null;
  if (jumlahRetur > 0) {
    returnStart = end - jumlahRetur + 1;
    returnEnd = end;
    seriRetur = formatSeriRange(kodeHuruf, returnStart, returnEnd);
  }

  return {
    jumlahKeluar,
    jumlahRetur,
    jumlahTerjual,
    totalNominal,
    seriTerjual,
    seriRetur,
    returnStart,
    returnEnd,
    kodeHuruf
  };
}

function updateReturModalPreview() {
  const distId = document.getElementById('retur-dist-id')?.value || '';
  const distObj = state.distributions.find((d) => d.id === distId);
  if (!distObj) return;

  const jmlReturRaw = parseInt(document.getElementById('retur-jumlah')?.value || '0', 10) || 0;
  const calc = calculateReturBreakdown(distObj, jmlReturRaw);

  const elTerjualJml = document.getElementById('retur-preview-terjual-jml');
  const elTerjualSeri = document.getElementById('retur-preview-terjual-seri');
  const elReturJml = document.getElementById('retur-preview-retur-jml');
  const elReturSeri = document.getElementById('retur-preview-retur-seri');
  const elNominal = document.getElementById('retur-preview-nominal');
  const elMech = document.getElementById('retur-preview-mechanism');

  if (elTerjualJml) elTerjualJml.textContent = `${formatNumber(calc.jumlahTerjual)} Lembar`;
  if (elTerjualSeri) elTerjualSeri.textContent = calc.seriTerjual;
  if (elReturJml) elReturJml.textContent = `${formatNumber(calc.jumlahRetur)} Lembar`;
  if (elReturSeri) elReturSeri.textContent = calc.seriRetur;
  if (elNominal) elNominal.textContent = formatRupiah(calc.totalNominal);

  if (elMech) {
    const alreadyReturned = (Number(distObj.jumlahRetur) || 0) > 0;
    if (alreadyReturned) {
      elMech.innerHTML = `<span class="text-amber-700 font-semibold">Info:</span> Sisa nomor seri (${escapeHtml(distObj.seriRetur)}) sudah dikembalikan ke stok.`;
    } else if (calc.jumlahRetur === 0) {
      elMech.innerHTML = `Semua nomor seri (<strong>${escapeHtml(distObj.seriKeluar)}</strong>) tercatat terpakai tanpa sisa.`;
    } else {
      const parentStock = state.stocks.find((s) => s.id === distObj.stockId);
      const canRollbackParent =
        parentStock &&
        calc.returnEnd !== null &&
        calc.returnEnd + 1 === Number(parentStock.angkaSisaMulai);

      if (canRollbackParent) {
        elMech.innerHTML = `<span class="text-emerald-700 font-semibold">Otomatis ke stok asal:</span> Sisa seri <strong>${escapeHtml(calc.seriRetur)}</strong> (+${formatNumber(calc.jumlahRetur)} Lbr) kembali ke batch asal.`;
      } else {
        elMech.innerHTML = `<span class="text-amber-700 font-semibold">Disimpan terpisah:</span> Sisa seri <strong>${escapeHtml(calc.seriRetur)}</strong> (+${formatNumber(calc.jumlahRetur)} Lbr) masuk ke stok retur.`;
      }
    }
  }
}

async function handleReturSubmit(e) {
  e.preventDefault();
  if (!state.currentUser) return;
  const distId = document.getElementById('retur-dist-id')?.value || '';
  const distObj = state.distributions.find((d) => d.id === distId);
  if (!distObj) return;

  const isAdmin = state.currentUser?.role === 'admin';
  if (!isAdmin) {
    const myDists = getMyDistributions();
    if (!myDists.some((d) => d.id === distId)) {
      showToast('error', 'Akses Ditolak', 'Anda hanya dapat mengembalikan karcis dari distribusi milik Anda sendiri.');
      return;
    }
  }
  const prevRetur = Number(distObj.jumlahRetur) || 0;
  const rawRetur = parseInt(document.getElementById('retur-jumlah')?.value || '0', 10);

  if (isNaN(rawRetur) || rawRetur < prevRetur || rawRetur > Number(distObj.jumlahKeluar)) {
    showToast(
      'warning',
      'Jumlah Retur Tidak Valid',
      `Jumlah sisa karcis harus antara ${formatNumber(prevRetur)} hingga ${formatNumber(distObj.jumlahKeluar)} lembar.`
    );
    return;
  }

  const effectiveRetur = rawRetur;
  const deltaRetur = Math.max(0, effectiveRetur - prevRetur);
  const newCatatan = sanitizePlainText(document.getElementById('retur-catatan')?.value || '', { maxLen: 250 });

  // Jika dikirim oleh Petugas (bukan Admin), kirim sebagai Ajuan Pengembalian ke notifikasi Admin
  if (!isAdmin) {
    if (deltaRetur <= 0) {
      showToast(
        'warning',
        'Masukkan Jumlah Pengembalian',
        'Tambahkan jumlah lembar karcis yang ingin diajukan pengembaliannya ke Admin.'
      );
      return;
    }
    try {
      const ok = await submitPetugasReturPengajuan({
        returMode: 'dist',
        distObj,
        lembar: deltaRetur,
        catatan: newCatatan
      });
      if (ok) {
        document.getElementById('modal-retur')?.classList.add('hidden');
      }
    } catch (err) {
      safeDebugWarn('handleReturSubmit:user', err);
      showToast('error', 'Gagal Mengirim Ajuan', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
    }
    return;
  }

  const calc = calculateReturBreakdown(distObj, effectiveRetur);
  const parsed = parseSeriRange(distObj.seriKeluar);
  const deltaStart = parsed ? parsed.end - effectiveRetur + 1 : calc.returnStart;
  const deltaEnd = parsed ? parsed.end - prevRetur : calc.returnEnd;
  const newStatus = isAdmin
    ? document.getElementById('retur-status')?.value || distObj.statusSetoran
    : distObj.statusSetoran;

  try {
    let returnMechanismNote = '';

    if (state.mode === 'cloud') {
      await runTransaction(db, async (tx) => {
        const distRef = doc(db, COL_DISTRIBUSI, distObj.id);
        const distSnap = await tx.get(distRef);
        if (!distSnap.exists()) throw new Error('Data distribusi tidak ditemukan.');

        if (deltaRetur > 0 && deltaStart !== null) {
          const parentRef = distObj.stockId ? doc(db, COL_STOCK, distObj.stockId) : null;
          const parentSnap = parentRef ? await tx.get(parentRef) : null;

          if (
            parentSnap &&
            parentSnap.exists() &&
            deltaEnd + 1 === Number(parentSnap.data().angkaSisaMulai)
          ) {
            const pData = parentSnap.data();
            tx.update(parentRef, {
              sisaStok: Number(pData.sisaStok) + deltaRetur,
              angkaSisaMulai: deltaStart
            });
            returnMechanismNote = 'Rollback ke Batch Induk';
          } else {
            const newReturStockRef = doc(collection(db, COL_STOCK));
            tx.set(newReturStockRef, {
              tahun: String(state.tahun),
              facilityId: distObj.facilityId,
              jenisFasilitas: distObj.jenisFasilitas,
              tarifSatuan: Number(distObj.tarifSatuan) || 0,
              kodeHuruf: calc.kodeHuruf || 'RET',
              angkaMulai: deltaStart,
              angkaSampai: deltaEnd,
              totalAwal: deltaRetur,
              sisaStok: deltaRetur,
              angkaSisaMulai: deltaStart,
              isReturBatch: true,
              createdAt: serverTimestamp()
            });
            returnMechanismNote = 'Batch Retur Baru (isReturBatch: true)';
          }
        }

        tx.update(distRef, {
          jumlahTerjual: calc.jumlahTerjual,
          jumlahRetur: calc.jumlahRetur,
          totalNominal: calc.totalNominal,
          seriTerjual: calc.seriTerjual,
          seriRetur: calc.seriRetur,
          statusSetoran: newStatus,
          catatan: newCatatan
        });
      });
    } else {
      // Local Mode Atomic Update
      const stocks = readLocalArray(LS_STOCK_KEY);
      if (deltaRetur > 0 && deltaStart !== null) {
        const pIdx = stocks.findIndex((s) => s.id === distObj.stockId);
        if (pIdx !== -1 && deltaEnd + 1 === Number(stocks[pIdx].angkaSisaMulai)) {
          stocks[pIdx].sisaStok = Number(stocks[pIdx].sisaStok) + deltaRetur;
          stocks[pIdx].angkaSisaMulai = deltaStart;
          returnMechanismNote = 'Rollback ke Batch Induk';
        } else {
          stocks.unshift({
            id: generateId('stk_ret'),
            tahun: String(state.tahun),
            facilityId: distObj.facilityId,
            jenisFasilitas: distObj.jenisFasilitas,
            tarifSatuan: Number(distObj.tarifSatuan) || 0,
            kodeHuruf: calc.kodeHuruf || 'RET',
            angkaMulai: deltaStart,
            angkaSampai: deltaEnd,
            totalAwal: deltaRetur,
            sisaStok: deltaRetur,
            angkaSisaMulai: deltaStart,
            isReturBatch: true,
            createdAt: new Date().toISOString()
          });
          returnMechanismNote = 'Batch Retur Baru (isReturBatch: true)';
        }
        writeLocalArray(LS_STOCK_KEY, stocks);
      }

      const dists = readLocalArray(LS_DISTRIBUSI_KEY);
      const dIdx = dists.findIndex((d) => d.id === distObj.id);
      if (dIdx !== -1) {
        dists[dIdx].jumlahTerjual = calc.jumlahTerjual;
        dists[dIdx].jumlahRetur = calc.jumlahRetur;
        dists[dIdx].totalNominal = calc.totalNominal;
        dists[dIdx].seriTerjual = calc.seriTerjual;
        dists[dIdx].seriRetur = calc.seriRetur;
        dists[dIdx].statusSetoran = newStatus;
        dists[dIdx].catatan = newCatatan;
        writeLocalArray(LS_DISTRIBUSI_KEY, dists);
      }
      refreshLocalState();
    }

    await logActivity(
      'RETUR_REKONSILIASI',
      `${isAdmin ? 'Admin' : 'Petugas'} memproses penyelesaian ${distObj.penerima}: Terpakai ${calc.jumlahTerjual} lbr (${calc.seriTerjual}), Retur ${calc.jumlahRetur} lbr (${calc.seriRetur}) [${newStatus}].`
    );

    document.getElementById('modal-retur')?.classList.add('hidden');
    showToast(
      'success',
      'Pengembalian Seri Berhasil Disimpan',
      calc.jumlahRetur > 0
        ? `Sisa ${formatNumber(calc.jumlahRetur)} lembar (${calc.seriRetur}) telah dikembalikan ke gudang stok (${returnMechanismNote || 'Tersimpan'}).`
        : `Data penggunaan nomor seri (${calc.seriTerjual}) berhasil diperbarui.`
    );
  } catch (err) {
    safeDebugWarn('handleReturSubmit:admin', err);
    showToast('error', 'Gagal Menyimpan Retur', getSafeErrorMessage(err, 'Terjadi kesalahan saat memproses retur.'));
  }
}

/* ==========================================================================
   15. VIEW 3: GUDANG STOK & VALIDASI ANTI-OVERLAP NOMOR SERI (ADMIN)
   ========================================================================== */

export function findOverlappingStockBatch(stocksList, facilityId, kodeHuruf, startNum, endNum, facilityName = '') {
  const code = String(kodeHuruf || '').trim().toUpperCase();
  const s = Number(startNum);
  const e = Number(endNum);
  const targetFacName = String(facilityName || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if ((!facilityId && !targetFacName) || !code || isNaN(s) || isNaN(e) || e < s) return null;

  const facNameById =
    typeof state !== 'undefined' && Array.isArray(state.facilities)
      ? new Map(
          state.facilities.map((f) => [
            f.id,
            String(f.namaFasilitas || '').trim().replace(/\s+/g, ' ').toLowerCase()
          ])
        )
      : null;

  return (
    stocksList.find((batch) => {
      if (batch.isReturBatch) return false;
      if (String(batch.kodeHuruf || '').trim().toUpperCase() !== code) return false;

      const sameId = Boolean(facilityId) && batch.facilityId === facilityId;
      const batchFacName = String(
        (facNameById && facNameById.get(batch.facilityId)) || batch.jenisFasilitas || ''
      )
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
      const sameName = Boolean(targetFacName) && batchFacName === targetFacName;
      if (!sameId && !sameName) return false;

      const bStart = Number(batch.angkaMulai);
      const bEnd = Number(batch.angkaSampai);
      return Math.max(s, bStart) <= Math.min(e, bEnd);
    }) || null
  );
}

function getRegisteredStockSummaries() {
  const facById = new Map(state.facilities.map((f) => [f.id, f]));
  const boardMap = new Map();

  // Papan informasi dipisahkan jika nama fasilitas, kode seri, atau tarifnya berbeda
  state.stocks.forEach((stk) => {
    const linkedFac = facById.get(stk.facilityId) || null;
    const displayName = String(linkedFac?.namaFasilitas || stk.jenisFasilitas || '').trim();
    const nameKey = normalizeFacilityName(displayName);
    if (!nameKey) return;

    const kodeSeri = normalizeKodeSeri(stk.kodeHuruf || linkedFac?.kodeDefault || '') || 'KRC';
    const matchedFac =
      linkedFac ||
      findFacilityByNameAndKode(displayName, kodeSeri) ||
      findFacilityByName(displayName) ||
      null;

    const resolvedTarif =
      stk.tarifSatuan !== undefined && stk.tarifSatuan !== null
        ? Math.max(0, Number(stk.tarifSatuan) || 0)
        : Math.max(0, Number(linkedFac?.tarifSatuan ?? matchedFac?.tarifSatuan ?? 0) || 0);

    const groupKey = `${nameKey}__${kodeSeri}__${resolvedTarif}`;
    const existing = boardMap.get(groupKey);
    const stkSisa = Number(stk.sisaStok) || 0;
    const stkSisaMulai = Number(stk.angkaSisaMulai) || 0;
    const stkSampai = Number(stk.angkaSampai) || 0;

    if (existing) {
      existing.sisa += stkSisa;
      existing.totalAwal += Number(stk.totalAwal) || 0;
      existing.batchCount += 1;
      if (stkSisa > 0 && stkSisaMulai > 0 && stkSampai >= stkSisaMulai) {
        existing.minSisaMulai =
          existing.minSisaMulai > 0 ? Math.min(existing.minSisaMulai, stkSisaMulai) : stkSisaMulai;
        existing.maxSampai = Math.max(existing.maxSampai, stkSampai);
      }
    } else {
      boardMap.set(groupKey, {
        key: groupKey,
        namaFasilitas: matchedFac?.namaFasilitas || displayName,
        kodeDefault: kodeSeri,
        tarifSatuan: resolvedTarif,
        sisa: stkSisa,
        totalAwal: Number(stk.totalAwal) || 0,
        batchCount: 1,
        minSisaMulai: stkSisa > 0 && stkSisaMulai > 0 && stkSampai >= stkSisaMulai ? stkSisaMulai : 0,
        maxSampai: stkSisa > 0 && stkSisaMulai > 0 && stkSampai >= stkSisaMulai ? stkSampai : 0
      });
    }
  });

  return Array.from(boardMap.values())
    .map((item) => ({
      ...item,
      isEmpty: item.sisa === 0,
      isLow: item.sisa < STOCK_LOW_THRESHOLD_LEMBAR
    }))
    .sort((a, b) => {
      const cmpName = String(a.namaFasilitas || '').localeCompare(String(b.namaFasilitas || ''), 'id');
      if (cmpName !== 0) return cmpName;
      const cmpKode = String(a.kodeDefault || '').localeCompare(String(b.kodeDefault || ''), 'id');
      if (cmpKode !== 0) return cmpKode;
      return (a.tarifSatuan || 0) - (b.tarifSatuan || 0);
    });
}

function prefillStockForm({ namaFasilitas, kodeHuruf, tarifSatuan }) {
  const facSelect = document.getElementById('stok-facility');
  const tarifInp = document.getElementById('stok-tarif');
  const kodeInp = document.getElementById('stok-kode');
  const formEl = document.getElementById('form-stok');
  if (!facSelect || !tarifInp || !kodeInp) return;

  resetStokFormHelperState();
  const matchedFac = findFacilityByName(namaFasilitas);
  facSelect.value = matchedFac ? matchedFac.id : '';
  kodeInp.value = normalizeKodeSeri(kodeHuruf || '');

  const resolvedTarif = matchedFac
    ? Math.max(0, Number(matchedFac.tarifSatuan) || 0)
    : tarifSatuan !== undefined && tarifSatuan !== null
      ? Math.max(0, Number(tarifSatuan) || 0)
      : '';
  tarifInp.value = resolvedTarif !== '' ? String(resolvedTarif) : '';

  if (kodeInp.value) kodeInp.dataset.manualEdited = 'true';

  switchView('stok');
  handleStokFacilitySelectChange({ forceSuggest: true });

  const mulaiInp = document.getElementById('stok-mulai');
  if (mulaiInp && !mulaiInp.value) {
    suggestNextStockSerial();
  }
  if (formEl) {
    formEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function renderStokSummaryAndPreview() {
  const boardItems = getRegisteredStockSummaries();
  const lowItems = boardItems.filter((item) => item.isLow);

  const warningPanel = document.getElementById('stok-low-warning-panel');
  if (warningPanel) {
    if (lowItems.length === 0) {
      warningPanel.className = 'hidden';
      warningPanel.innerHTML = '';
    } else {
      const hasEmpty = lowItems.some((item) => item.isEmpty);
      warningPanel.className = `rounded-2xl border ${
        hasEmpty ? 'border-rose-200 bg-rose-50/80' : 'border-amber-300 bg-amber-50/80'
      } p-4 sm:p-5 space-y-3`;

      const itemsHtml = lowItems
        .map((item) => {
          const bdl = toBendelLembar(item.sisa);
          const pillClass = item.isEmpty
            ? 'bg-rose-600 text-white'
            : 'bg-amber-500 text-slate-950';
          const pillText = item.isEmpty ? 'Habis (0)' : '< 2 Bendel';
          return `
            <div class="flex items-center justify-between gap-2.5 bg-white rounded-xl border ${
              item.isEmpty ? 'border-rose-200' : 'border-amber-200'
            } px-3.5 py-2.5 shadow-2xs">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <p class="text-xs font-bold text-slate-900 truncate">${escapeHtml(item.namaFasilitas)}</p>
                  <span class="px-1.5 py-0.5 rounded text-[10px] font-mono-seri font-semibold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">${escapeHtml(item.kodeDefault)}</span>
                </div>
                <p class="text-[11px] text-slate-600 mt-0.5 tabular-nums">
                  Sisa: <strong class="${item.isEmpty ? 'text-rose-600' : 'text-amber-700'}">${bdl.shortFormatted}</strong> (${formatNumber(item.sisa)} Lbr)
                </p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold ${pillClass}">${pillText}</span>
                <button
                  type="button"
                  data-prefill-stok-name="${escapeHtml(item.namaFasilitas)}"
                  data-prefill-stok-kode="${escapeHtml(item.kodeDefault)}"
                  data-prefill-stok-tarif="${escapeHtml(String(item.tarifSatuan))}"
                  class="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 text-[11px] font-semibold transition"
                >
                  + Tambah
                </button>
              </div>
            </div>
          `;
        })
        .join('');

      warningPanel.innerHTML = `
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5">
            <span class="w-2.5 h-2.5 rounded-full ${hasEmpty ? 'bg-rose-600' : 'bg-amber-500'} animate-ping"></span>
            <h3 class="text-xs sm:text-sm font-extrabold ${
              hasEmpty ? 'text-rose-950' : 'text-amber-950'
            } uppercase tracking-wide">
              Peringatan Stok Di Bawah 2 Bendel / 200 Lembar (${lowItems.length} Stok)
            </h3>
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          ${itemsHtml}
        </div>
      `;
    }
  }

  const cardsEl = document.getElementById('stok-facility-summary-cards');
  if (cardsEl) {
    if (boardItems.length === 0) {
      cardsEl.innerHTML = `
        <div class="col-span-full bg-white rounded-2xl border border-dashed border-slate-300 p-5 text-center text-xs sm:text-sm text-slate-500">
          Belum ada stok karcis pada tahun anggaran ini.
        </div>
      `;
    } else {
      cardsEl.innerHTML = boardItems
        .map((item) => {
          const bdl = toBendelLembar(item.sisa);
          const cardStyle = item.isEmpty
            ? 'border-rose-300 bg-rose-50/40'
            : item.isLow
              ? 'border-amber-300 bg-amber-50/40'
              : 'border-slate-200/90 bg-white';
          const qtyColor = item.isEmpty
            ? 'text-rose-600'
            : item.isLow
              ? 'text-amber-700'
              : 'text-slate-900';
          const lowBadge = item.isEmpty
            ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-600 text-white shrink-0">Habis</span>'
            : item.isLow
              ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-slate-950 shrink-0">&lt; 2 Bendel</span>'
              : '';
          const seriRangeLine =
            item.minSisaMulai > 0 && item.maxSampai >= item.minSisaMulai
              ? `<p class="text-[11px] font-mono-seri text-slate-400 mt-0.5 truncate">Seri: ${escapeHtml(formatSeriRange(item.kodeDefault, item.minSisaMulai, item.maxSampai))}</p>`
              : '';
          return `
            <div class="rounded-2xl border ${cardStyle} p-4 shadow-2xs flex flex-col justify-between">
              <div class="flex items-start justify-between gap-2">
                <p class="text-xs font-semibold text-slate-800 truncate">${escapeHtml(item.namaFasilitas)}</p>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-mono-seri font-semibold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">${escapeHtml(item.kodeDefault || 'KRC')}</span>
              </div>
              <div class="mt-2">
                <div class="flex items-center justify-between gap-2">
                  <p class="text-base font-bold ${qtyColor} tabular-nums">${bdl.shortFormatted}</p>
                  ${lowBadge}
                </div>
                <p class="text-[11px] text-slate-500 tabular-nums">${formatNumber(item.sisa)} Lembar • ${formatRupiah(item.tarifSatuan)}/lbr</p>
                ${seriRangeLine}
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  // Live Preview Pendaftaran Batch Stok Baru
  const facId = document.getElementById('stok-facility')?.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;
  const rawFacName = String(selectedFac?.namaFasilitas || '').trim();
  const kode = normalizeKodeSeri(document.getElementById('stok-kode')?.value || '');
  const tarifVal = selectedFac
    ? Math.max(0, Number(selectedFac.tarifSatuan) || 0)
    : Math.max(0, Number(document.getElementById('stok-tarif')?.value || 0) || 0);
  const mulai = parseInt(document.getElementById('stok-mulai')?.value || '0', 10);
  const sampai = parseInt(document.getElementById('stok-sampai')?.value || '0', 10);

  const badgeEl = document.getElementById('preview-stok-status-badge');
  const seriEl = document.getElementById('preview-stok-seri');
  const fisikEl = document.getElementById('preview-stok-fisik');
  const lembarSubEl = document.getElementById('preview-stok-lembar-sub');
  const nilaiEl = document.getElementById('preview-stok-nilai');
  const overlapEl = document.getElementById('preview-stok-overlap');
  const submitBtn = document.getElementById('btn-submit-stok');

  if (!selectedFac || !rawFacName || !kode || isNaN(mulai) || isNaN(sampai) || mulai <= 0 || sampai <= 0) {
    if (badgeEl) {
      badgeEl.textContent = 'Siap input';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-white text-slate-600 border border-slate-200 font-medium';
    }
    if (seriEl) seriEl.textContent = '—';
    if (fisikEl) fisikEl.textContent = '0 Bendel + 0 Lembar';
    if (lembarSubEl) lembarSubEl.textContent = '(0 Lembar)';
    if (nilaiEl) nilaiEl.textContent = 'Rp 0';
    if (overlapEl) overlapEl.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = false;
    return;
  }

  if (sampai < mulai) {
    if (badgeEl) {
      badgeEl.textContent = 'Cek nomor';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200 font-medium';
    }
    if (seriEl) seriEl.textContent = 'Nomor Sampai < Nomor Mulai';
    if (overlapEl) {
      overlapEl.className = 'rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700';
      overlapEl.textContent = 'Angka sampai harus lebih besar atau sama dengan angka mulai.';
      overlapEl.classList.remove('hidden');
    }
    if (submitBtn) submitBtn.disabled = true;
    return;
  }

  const totalAwal = sampai - mulai + 1;
  const bdl = toBendelLembar(totalAwal);
  const nilai = totalAwal * tarifVal;

  if (seriEl) seriEl.textContent = formatSeriRange(kode, mulai, sampai);
  if (fisikEl) fisikEl.textContent = bdl.formatted;
  if (lembarSubEl) lembarSubEl.textContent = `(${formatNumber(totalAwal)} Lembar)`;
  if (nilaiEl) nilaiEl.textContent = formatRupiah(nilai);

  const overlapBatch =
    rawFacName && kode ? findOverlappingStockBatch(state.stocks, facId, kode, mulai, sampai, rawFacName) : null;
  if (overlapBatch) {
    if (badgeEl) {
      badgeEl.textContent = 'Seri sudah ada';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200 font-medium';
    }
    if (overlapEl) {
      overlapEl.className = 'rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700';
      overlapEl.innerHTML = `<strong>Nomor seri bentrok:</strong> Sudah ada di batch <strong>${escapeHtml(formatSeriRange(overlapBatch.kodeHuruf, overlapBatch.angkaMulai, overlapBatch.angkaSampai))}</strong>.`;
      overlapEl.classList.remove('hidden');
    }
    if (submitBtn) submitBtn.disabled = true;
  } else {
    if (badgeEl) {
      badgeEl.textContent = 'Siap simpan';
      badgeEl.className = 'text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 border border-emerald-200 font-medium';
    }
    if (overlapEl) overlapEl.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = false;
  }
}

function resetStokFormHelperState() {
  const facSel = document.getElementById('stok-facility');
  const tarifInp = document.getElementById('stok-tarif');
  const kodeInp = document.getElementById('stok-kode');
  const mulaiInp = document.getElementById('stok-mulai');
  const sampaiInp = document.getElementById('stok-sampai');

  [facSel, tarifInp, kodeInp, mulaiInp, sampaiInp].forEach((el) => {
    if (!el) return;
    delete el.dataset.autofilled;
    delete el.dataset.manualEdited;
    delete el.dataset.lastMatchedFacId;
  });

  if (tarifInp) {
    tarifInp.value = '';
  }
}

function handleStokFacilitySelectChange(options = {}) {
  const facSel = document.getElementById('stok-facility');
  const tarifInp = document.getElementById('stok-tarif');
  const kodeInp = document.getElementById('stok-kode');
  if (!facSel || !tarifInp || !kodeInp) return;

  const facId = facSel.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;

  if (selectedFac) {
    const isNewMatch = facSel.dataset.lastMatchedFacId !== selectedFac.id;
    facSel.dataset.lastMatchedFacId = selectedFac.id;

    tarifInp.value = String(Math.max(0, Number(selectedFac.tarifSatuan) || 0));
    tarifInp.dataset.autofilled = 'true';

    if (isNewMatch || options.forceSuggest) {
      const mulaiInp = document.getElementById('stok-mulai');
      if (mulaiInp && (!mulaiInp.value || mulaiInp.dataset.autofilled === 'true')) {
        suggestNextStockSerial();
        return;
      }
    }
  } else {
    facSel.dataset.lastMatchedFacId = '';
    tarifInp.value = '';
    delete tarifInp.dataset.autofilled;
  }

  renderStokSummaryAndPreview();
}

function handleStokFacilityNameChange(options = {}) {
  handleStokFacilitySelectChange(options);
}

function suggestNextStockSerial() {
  const facId = document.getElementById('stok-facility')?.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;
  const rawName = String(selectedFac?.namaFasilitas || '').trim();
  const targetNameKey = normalizeFacilityName(rawName);
  const kode = normalizeKodeSeri(document.getElementById('stok-kode')?.value || '');
  const mulaiInput = document.getElementById('stok-mulai');
  const sampaiInput = document.getElementById('stok-sampai');
  if (!mulaiInput) return;

  const facNameById = new Map(
    state.facilities.map((f) => [f.id, normalizeFacilityName(f.namaFasilitas)])
  );

  const sameBatches =
    targetNameKey && kode
      ? state.stocks.filter((s) => {
          if (s.isReturBatch) return false;
          const sNameKey = normalizeFacilityName(facNameById.get(s.facilityId) || s.jenisFasilitas);
          const sameFac = (facId && s.facilityId === facId) || sNameKey === targetNameKey;
          if (!sameFac) return false;
          return normalizeKodeSeri(s.kodeHuruf) === kode;
        })
      : [];

  const maxEnd = sameBatches.reduce((max, b) => Math.max(max, Number(b.angkaSampai) || 0), 0);
  const nextStart = maxEnd + 1;
  mulaiInput.value = String(nextStart);
  mulaiInput.dataset.autofilled = 'true';
  if (sampaiInput && (!sampaiInput.value || Number(sampaiInput.value) < nextStart || sampaiInput.dataset.autofilled === 'true')) {
    sampaiInput.value = String(nextStart + 499); // Default +5 Bendel (500 lembar)
    sampaiInput.dataset.autofilled = 'true';
  }
  renderStokSummaryAndPreview();
}

async function handleStokSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('mendaftarkan batch stok gudang')) return;

  const facId = document.getElementById('stok-facility')?.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;
  const kodeHuruf = sanitizeKodeSeriInput(document.getElementById('stok-kode')?.value || '');
  const angkaMulai = sanitizePositiveInt(document.getElementById('stok-mulai')?.value || '0', { min: 1, max: 9999999 });
  const angkaSampai = sanitizePositiveInt(document.getElementById('stok-sampai')?.value || '0', { min: 1, max: 9999999 });

  if (!selectedFac) {
    showToast(
      'warning',
      'Fasilitas Belum Dipilih',
      'Pilih fasilitas yang sudah terdaftar pada menu Fasilitas & Tarif terlebih dahulu.'
    );
    return;
  }

  if (!kodeHuruf) {
    showToast('warning', 'Kode Seri Belum Valid', 'Masukkan kode seri karcis berupa huruf/angka (maksimal 12 karakter).');
    return;
  }

  const tarifSatuan = Math.max(0, Number(selectedFac.tarifSatuan) || 0);
  if (!Number.isFinite(tarifSatuan) || tarifSatuan < 0) {
    showToast('warning', 'Tarif Belum Valid', 'Tarif fasilitas tidak valid. Periksa data pada Fasilitas & Tarif.');
    return;
  }

  if (!angkaMulai || !angkaSampai || angkaSampai < angkaMulai || angkaSampai - angkaMulai + 1 > 1000000) {
    showToast('warning', 'Rentang Nomor Seri Tidak Valid', 'Pastikan nomor seri mulai >= 1, nomor sampai >= nomor mulai, dan maksimal 1.000.000 lembar per batch.');
    return;
  }

  const overlap = findOverlappingStockBatch(
    state.stocks,
    selectedFac.id,
    kodeHuruf,
    angkaMulai,
    angkaSampai,
    selectedFac.namaFasilitas
  );
  if (overlap) {
    showToast(
      'error',
      'Nomor Seri Tumpang Tindih (Overlap)',
      `Rentang tersebut beririsan dengan batch ${formatSeriRange(overlap.kodeHuruf, overlap.angkaMulai, overlap.angkaSampai)}.`
    );
    return;
  }

  const totalAwal = angkaSampai - angkaMulai + 1;
  const seriRange = formatSeriRange(kodeHuruf, angkaMulai, angkaSampai);

  try {
    const newBatchPayload = {
      tahun: String(state.tahun),
      tanggalMasuk: getTodayISO(),
      facilityId: selectedFac.id,
      jenisFasilitas: selectedFac.namaFasilitas,
      tarifSatuan,
      kodeHuruf,
      angkaMulai,
      angkaSampai,
      totalAwal,
      sisaStok: totalAwal,
      angkaSisaMulai: angkaMulai,
      isReturBatch: false
    };

    if (state.mode === 'cloud') {
      await addDoc(collection(db, COL_STOCK), {
        ...newBatchPayload,
        createdAt: serverTimestamp()
      });
    } else {
      const stocks = readLocalArray(LS_STOCK_KEY);
      stocks.unshift({
        id: generateId('stk'),
        ...newBatchPayload,
        createdAt: new Date().toISOString()
      });
      writeLocalArray(LS_STOCK_KEY, stocks);
      refreshLocalState();
    }

    await logActivity(
      'TAMBAH_STOK',
      `Pemasukan stok ${selectedFac.namaFasilitas} [Seri ${kodeHuruf}] (${formatRupiah(tarifSatuan)}/lembar): ${seriRange} (${formatNumber(totalAwal)} lembar).`
    );
    notifyCrossTabSync('stocks');

    const form = document.getElementById('form-stok');
    if (form) form.reset();
    resetStokFormHelperState();
    populateFacilitySelects();
    renderStokSummaryAndPreview();

    showToast(
      'success',
      `Stok Seri ${kodeHuruf} Ditambahkan`,
      `${selectedFac.namaFasilitas}: batch ${seriRange} (${toBendelLembar(totalAwal).shortFormatted}) telah ditambahkan.`
    );
  } catch (err) {
    safeDebugWarn('handleStokSubmit', err);
    showToast('error', 'Gagal Menyimpan Stok', getSafeErrorMessage(err, 'Terjadi kesalahan saat menyimpan batch stok.'));
  }
}

function renderStokTable() {
  const tbody = document.getElementById('stok-table-body');
  const mobileCards = document.getElementById('stok-mobile-cards');
  const pageInfo = document.getElementById('stok-pagination-info');
  const pageControls = document.getElementById('stok-pagination-controls');

  if (!tbody || !mobileCards) return;

  const { search, facilityId, status, page, perPage } = state.filters.stok;
  const q = search.trim().toLowerCase();

  const filtered = state.stocks.filter((s) => {
    const sisaNum = Number(s.sisaStok) || 0;
    if (facilityId !== 'ALL' && s.facilityId !== facilityId) return false;
    if (status === 'AVAILABLE' && sisaNum <= 0) return false;
    if (status === 'LOW' && sisaNum >= STOCK_LOW_THRESHOLD_LEMBAR) return false;
    if (status === 'EMPTY' && sisaNum > 0) return false;
    if (status === 'RETUR' && !s.isReturBatch) return false;
    if (!q) return true;
    const rangeStr = formatSeriRange(s.kodeHuruf, s.angkaMulai, s.angkaSampai).toLowerCase();
    return (
      String(s.jenisFasilitas || '').toLowerCase().includes(q) ||
      String(s.kodeHuruf || '').toLowerCase().includes(q) ||
      rangeStr.includes(q)
    );
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  state.filters.stok.page = currentPage;

  const startIdx = (currentPage - 1) * perPage;
  const pageItems = filtered.slice(startIdx, startIdx + perPage);

  if (pageInfo) {
    pageInfo.textContent =
      totalItems === 0
        ? 'Menampilkan 0 dari 0 batch'
        : `Menampilkan ${startIdx + 1}–${Math.min(startIdx + perPage, totalItems)} dari ${totalItems} batch`;
  }

  renderPaginationControls(pageControls, currentPage, totalPages, (newPage) => {
    state.filters.stok.page = newPage;
    renderStokTable();
  });

  if (pageItems.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="py-10 text-center text-slate-400">Tidak ada batch stok karcis yang sesuai filter.</td>
      </tr>
    `;
    mobileCards.innerHTML = `<div class="py-8 text-center text-slate-400 text-xs">Tidak ada batch stok.</div>`;
    return;
  }

  tbody.innerHTML = pageItems
    .map((s) => {
      const awalRange = formatSeriRange(s.kodeHuruf, s.angkaMulai, s.angkaSampai);
      const totalAwal = Number(s.totalAwal) || 0;
      const sisa = Number(s.sisaStok) || 0;
      const sisaRange =
        sisa > 0
          ? formatSeriRange(s.kodeHuruf, s.angkaSisaMulai, s.angkaSampai)
          : 'Habis';
      const bdlAwal = toBendelLembar(totalAwal);
      const bdlSisa = toBendelLembar(sisa);

      const batchBadge = s.isReturBatch
        ? '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">Stok Retur</span>'
        : '<span class="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-blue-50 text-blue-700 border border-blue-200">Stok Utama</span>';

      const sisaWarnBadge =
        sisa === 0
          ? '<span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700 border border-rose-200">Habis</span>'
          : sisa < STOCK_LOW_THRESHOLD_LEMBAR
            ? '<span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200">&lt; 2 Bdl</span>'
            : '';
      const sisaTextColor =
        sisa === 0 ? 'text-rose-600' : sisa < STOCK_LOW_THRESHOLD_LEMBAR ? 'text-amber-700' : 'text-emerald-700';

      return `
        <tr class="hover:bg-slate-50/80 transition">
          <td class="py-3 px-3.5">
            <p class="font-semibold text-slate-900">${escapeHtml(s.jenisFasilitas)}</p>
            <p class="text-[11px] text-slate-500">${formatRupiah(s.tarifSatuan)} / lembar</p>
          </td>
          <td class="py-3 px-3.5">${batchBadge}</td>
          <td class="py-3 px-3.5 font-mono-seri font-semibold text-slate-800 text-xs">${escapeHtml(awalRange)}</td>
          <td class="py-3 px-3.5 font-mono-seri font-semibold ${
            sisa > 0 ? 'text-blue-700' : 'text-slate-400'
          } text-xs">${escapeHtml(sisaRange)}</td>
          <td class="py-3 px-3.5 tabular-nums">
            <span class="font-bold text-slate-800">${bdlAwal.shortFormatted}</span>
            <span class="block text-[11px] text-slate-500">${formatNumber(totalAwal)} Lembar</span>
          </td>
          <td class="py-3 px-3.5 tabular-nums">
            <span class="font-bold ${sisaTextColor}">${bdlSisa.shortFormatted}</span>${sisaWarnBadge}
            <span class="block text-[11px] text-slate-500">${formatNumber(sisa)} Lembar</span>
          </td>
          <td class="py-3 px-3.5 text-right whitespace-nowrap">
            <div class="inline-flex items-center justify-end gap-1">
              <button type="button" data-edit-stok="${escapeHtml(s.id)}" title="Edit Stok" aria-label="Edit Stok" class="p-1.5 rounded-xl text-slate-400 hover:text-blue-700 hover:bg-blue-50 transition">
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                </svg>
              </button>
              <button type="button" data-delete-stok="${escapeHtml(s.id)}" title="Hapus Stok" aria-label="Hapus Stok" class="p-1.5 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition">
                <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  mobileCards.innerHTML = pageItems
    .map((s) => {
      const awalRange = formatSeriRange(s.kodeHuruf, s.angkaMulai, s.angkaSampai);
      const totalAwal = Number(s.totalAwal) || 0;
      const sisa = Number(s.sisaStok) || 0;
      const bdlAwal = toBendelLembar(totalAwal);
      const bdlSisa = toBendelLembar(sisa);
      const sisaWarnBadge =
        sisa === 0
          ? '<span class="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700">Habis</span>'
          : sisa < STOCK_LOW_THRESHOLD_LEMBAR
            ? '<span class="ml-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">&lt; 2 Bdl</span>'
            : '';
      const sisaTextColor =
        sisa === 0 ? 'text-rose-600' : sisa < STOCK_LOW_THRESHOLD_LEMBAR ? 'text-amber-700' : 'text-emerald-700';
      return `
        <div class="rounded-xl border border-slate-200 p-4 space-y-2 bg-white">
          <div class="flex items-start justify-between">
            <div>
              <p class="font-semibold text-slate-900 text-sm">${escapeHtml(s.jenisFasilitas)}</p>
              <p class="text-xs font-mono-seri text-blue-700 font-semibold">${escapeHtml(awalRange)}</p>
            </div>
            <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold ${
              s.isReturBatch ? 'bg-amber-100 text-amber-800' : 'bg-blue-50 text-blue-700'
            }">${s.isReturBatch ? 'Retur' : 'Utama'}</span>
          </div>
          <div class="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 text-xs tabular-nums">
            <div>
              <span class="text-slate-500 block text-[11px]">Jumlah Awal</span>
              <strong class="text-slate-800">${bdlAwal.shortFormatted}</strong>
              <span class="block text-[11px] text-slate-500">${formatNumber(totalAwal)} Lembar</span>
            </div>
            <div>
              <span class="text-slate-500 block text-[11px]">Sisa Stok</span>
              <strong class="${sisaTextColor}">${bdlSisa.shortFormatted}</strong>${sisaWarnBadge}
              <span class="block text-[11px] text-slate-500">${formatNumber(sisa)} Lembar</span>
            </div>
          </div>
          <div class="flex items-center justify-end gap-3 pt-1">
            <button type="button" data-edit-stok="${escapeHtml(s.id)}" title="Edit Stok" class="inline-flex items-center gap-1 text-xs text-blue-700 font-semibold">
              <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
              </svg>
              Edit
            </button>
            <button type="button" data-delete-stok="${escapeHtml(s.id)}" class="text-xs text-rose-600 font-semibold">Hapus</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function updateEditStockPreview() {
  const stockId = document.getElementById('edit-stok-id')?.value || '';
  const stk = state.stocks.find((s) => s.id === stockId);
  const facId = document.getElementById('edit-stok-facility')?.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;
  const tarifInput = document.getElementById('edit-stok-tarif');
  const kode = sanitizeKodeSeriInput(document.getElementById('edit-stok-kode')?.value || '');
  const mulai = sanitizePositiveInt(document.getElementById('edit-stok-mulai')?.value || '0', { min: 1, max: 9999999 });
  const sampai = sanitizePositiveInt(document.getElementById('edit-stok-sampai')?.value || '0', { min: 1, max: 9999999 });
  const infoEl = document.getElementById('edit-stok-preview-info');

  if (tarifInput && selectedFac) {
    tarifInput.value = String(Math.max(0, Number(selectedFac.tarifSatuan) || 0));
  }
  if (!stk || !infoEl) return;

  const sudahKeluar = Math.max(0, (Number(stk.totalAwal) || 0) - (Number(stk.sisaStok) || 0));
  if (!kode || !mulai || !sampai || sampai < mulai) {
    infoEl.className = 'rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-800';
    infoEl.textContent = 'Lengkapi kode seri serta rentang nomor (Sampai Nomor >= Dari Nomor).';
    return;
  }

  const totalBaru = sampai - mulai + 1;
  const sisaBaru = totalBaru - sudahKeluar;
  const seriBaru = formatSeriRange(kode, mulai, sampai);

  if (sisaBaru < 0) {
    infoEl.className = 'rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700 font-medium';
    infoEl.textContent = `Total lembar baru (${formatNumber(totalBaru)}) lebih kecil dari jumlah yang sudah dikeluarkan (${formatNumber(sudahKeluar)} Lembar).`;
    return;
  }

  const otherStocks = state.stocks.filter((b) => b.id !== stk.id);
  const overlap =
    !stk.isReturBatch && selectedFac
      ? findOverlappingStockBatch(otherStocks, selectedFac.id, kode, mulai, sampai, selectedFac.namaFasilitas)
      : null;

  if (overlap) {
    infoEl.className = 'rounded-xl bg-rose-50 border border-rose-200 p-3 text-xs text-rose-700 font-medium';
    infoEl.textContent = `Rentang seri tumpang tindih dengan batch lain: ${formatSeriRange(overlap.kodeHuruf, overlap.angkaMulai, overlap.angkaSampai)}.`;
    return;
  }

  infoEl.className = 'rounded-xl bg-blue-50/70 border border-blue-200 p-3 text-xs text-slate-700 leading-relaxed';
  infoEl.innerHTML = `Seri Baru: <strong class="font-mono-seri text-blue-800">${escapeHtml(seriBaru)}</strong> (${formatNumber(totalBaru)} Lembar) &bull; Sudah keluar: <strong>${formatNumber(sudahKeluar)} Lembar</strong> &bull; Sisa baru: <strong class="text-emerald-700">${formatNumber(sisaBaru)} Lembar</strong>`;
}

function openEditStockModal(stockId) {
  if (!requireAdmin('mengedit batch stok gudang')) return;
  const stk = state.stocks.find((s) => s.id === stockId);
  if (!stk) return;

  populateFacilitySelects();

  const modal = document.getElementById('modal-edit-stock');
  const idInput = document.getElementById('edit-stok-id');
  const facSelect = document.getElementById('edit-stok-facility');
  const tarifInput = document.getElementById('edit-stok-tarif');
  const kodeInput = document.getElementById('edit-stok-kode');
  const mulaiInput = document.getElementById('edit-stok-mulai');
  const sampaiInput = document.getElementById('edit-stok-sampai');
  const tglInput = document.getElementById('edit-stok-tanggal');

  if (!modal || !idInput || !facSelect || !kodeInput || !mulaiInput || !sampaiInput) return;

  idInput.value = stk.id;
  if (stk.facilityId && Array.from(facSelect.options).some((o) => o.value === stk.facilityId)) {
    facSelect.value = stk.facilityId;
  } else {
    const byName = state.facilities.find(
      (f) => normalizeFacilityName(f.namaFasilitas) === normalizeFacilityName(stk.jenisFasilitas)
    );
    facSelect.value = byName ? byName.id : '';
  }

  const matchedFac = state.facilities.find((f) => f.id === facSelect.value);
  if (tarifInput) {
    tarifInput.value = String(
      matchedFac ? Number(matchedFac.tarifSatuan) || 0 : Number(stk.tarifSatuan) || 0
    );
  }
  kodeInput.value = String(stk.kodeHuruf || '').toUpperCase();
  mulaiInput.value = String(Number(stk.angkaMulai) || 1);
  sampaiInput.value = String(Number(stk.angkaSampai) || 1);
  if (tglInput) {
    tglInput.value = getStockDateISO(stk) || getTodayISO();
  }

  updateEditStockPreview();
  modal.classList.remove('hidden');
}

async function handleEditStockSubmit(e) {
  e.preventDefault();
  if (!requireAdmin('mengedit batch stok gudang')) return;

  const stockId = document.getElementById('edit-stok-id')?.value || '';
  const stk = state.stocks.find((s) => s.id === stockId);
  if (!stk) return;

  const facId = document.getElementById('edit-stok-facility')?.value || '';
  const selectedFac = state.facilities.find((f) => f.id === facId) || null;
  const kodeHuruf = sanitizeKodeSeriInput(document.getElementById('edit-stok-kode')?.value || '');
  const angkaMulai = sanitizePositiveInt(document.getElementById('edit-stok-mulai')?.value || '0', { min: 1, max: 9999999 });
  const angkaSampai = sanitizePositiveInt(document.getElementById('edit-stok-sampai')?.value || '0', { min: 1, max: 9999999 });
  const tanggalMasuk = sanitizePlainText(document.getElementById('edit-stok-tanggal')?.value || '', { maxLen: 20 });

  if (!selectedFac) {
    showToast('warning', 'Fasilitas Belum Dipilih', 'Pilih fasilitas dari daftar Fasilitas & Tarif.');
    return;
  }
  if (!kodeHuruf) {
    showToast('warning', 'Kode Seri Tidak Valid', 'Masukkan kode seri karcis (maksimal 12 karakter huruf/angka).');
    return;
  }
  if (!angkaMulai || !angkaSampai || angkaSampai < angkaMulai || angkaSampai - angkaMulai + 1 > 1000000) {
    showToast('warning', 'Rentang Nomor Seri Tidak Valid', 'Pastikan nomor seri mulai >= 1, sampai >= mulai, dan maksimal 1.000.000 lembar.');
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggalMasuk)) {
    showToast('warning', 'Tanggal Masuk Tidak Valid', 'Pilih tanggal masuk yang valid.');
    return;
  }

  const sudahKeluar = Math.max(0, (Number(stk.totalAwal) || 0) - (Number(stk.sisaStok) || 0));
  const totalAwal = angkaSampai - angkaMulai + 1;
  const sisaStok = totalAwal - sudahKeluar;
  if (sisaStok < 0) {
    showToast(
      'warning',
      'Jumlah Kurang dari Karcis Keluar',
      `Batch ini sudah mengeluarkan ${formatNumber(sudahKeluar)} lembar, sehingga total lembar tidak boleh kurang dari ${formatNumber(sudahKeluar)}.`
    );
    return;
  }

  if (!stk.isReturBatch) {
    const otherStocks = state.stocks.filter((b) => b.id !== stk.id);
    const overlap = findOverlappingStockBatch(
      otherStocks,
      selectedFac.id,
      kodeHuruf,
      angkaMulai,
      angkaSampai,
      selectedFac.namaFasilitas
    );
    if (overlap) {
      showToast(
        'error',
        'Nomor Seri Tumpang Tindih (Overlap)',
        `Rentang tersebut beririsan dengan batch ${formatSeriRange(overlap.kodeHuruf, overlap.angkaMulai, overlap.angkaSampai)}.`
      );
      return;
    }
  }

  const tarifSatuan = Math.max(0, Number(selectedFac.tarifSatuan) || 0);
  const angkaSisaMulai = angkaMulai + sudahKeluar;
  const newSeriRange = formatSeriRange(kodeHuruf, angkaMulai, angkaSampai);

  const confirmed = await showConfirmModal({
    title: 'Simpan Perubahan Stok Karcis?',
    message: `Apakah Anda yakin ingin menyimpan perubahan stok "${selectedFac.namaFasilitas}" menjadi seri ${newSeriRange} (${formatNumber(
      totalAwal
    )} lembar, sisa ${formatNumber(sisaStok)} lembar)?`,
    confirmText: 'Ya, Simpan Perubahan',
    variant: 'primary'
  });
  if (!confirmed) return;

  const updatedPayload = {
    tanggalMasuk,
    facilityId: selectedFac.id,
    jenisFasilitas: selectedFac.namaFasilitas,
    tarifSatuan,
    kodeHuruf,
    angkaMulai,
    angkaSampai,
    totalAwal,
    sisaStok,
    angkaSisaMulai
  };

  try {
    if (state.mode === 'cloud') {
      await updateDoc(doc(db, COL_STOCK, stockId), updatedPayload);
    } else {
      const stocks = readLocalArray(LS_STOCK_KEY);
      const idx = stocks.findIndex((s) => s.id === stockId);
      if (idx !== -1) {
        stocks[idx] = { ...stocks[idx], ...updatedPayload };
        writeLocalArray(LS_STOCK_KEY, stocks);
      }
      refreshLocalState();
    }

    const oldRange = formatSeriRange(stk.kodeHuruf, stk.angkaMulai, stk.angkaSampai);
    await logActivity(
      'EDIT_STOK',
      `Admin memperbarui batch stok ${stk.jenisFasilitas} (${oldRange}) menjadi ${selectedFac.namaFasilitas} (${newSeriRange}).`
    );
    notifyCrossTabSync('stocks');
    document.getElementById('modal-edit-stock')?.classList.add('hidden');
    showToast('success', 'Perubahan Stok Disimpan', `Batch stok ${selectedFac.namaFasilitas} (${newSeriRange}) berhasil diperbarui.`);
  } catch (err) {
    safeDebugWarn('handleEditStockSubmit', err);
    showToast('error', 'Gagal Memperbarui Stok', getSafeErrorMessage(err, 'Terjadi kesalahan saat memperbarui batch stok.'));
  }
}

async function handleDeleteStockBatch(stockId) {
  if (!requireAdmin('menghapus batch stok gudang')) return;
  const stk = state.stocks.find((s) => s.id === stockId);
  if (!stk) return;

  const rangeStr = formatSeriRange(stk.kodeHuruf, stk.angkaMulai, stk.angkaSampai);
  const confirmed = await showConfirmModal({
    title: 'Hapus Batch Stok Gudang?',
    message: `Batch stok "${stk.jenisFasilitas}" (${rangeStr}) dengan sisa ${formatNumber(stk.sisaStok)} lembar akan dihapus dari gudang.`,
    confirmText: 'Ya, Hapus Batch',
    variant: 'danger'
  });
  if (!confirmed) return;

  try {
    if (state.mode === 'cloud') {
      await deleteDoc(doc(db, COL_STOCK, stockId));
    } else {
      const stocks = readLocalArray(LS_STOCK_KEY).filter((s) => s.id !== stockId);
      writeLocalArray(LS_STOCK_KEY, stocks);
      refreshLocalState();
    }

    await logActivity('HAPUS_STOK', `Admin menghapus batch stok ${stk.jenisFasilitas} (${rangeStr}).`);
    showToast('info', 'Batch Stok Dihapus', `Batch ${rangeStr} telah dihapus.`);
  } catch (err) {
    safeDebugWarn('handleDeleteStockBatch', err);
    showToast('error', 'Gagal Menghapus Stok', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
  }
}

/* ==========================================================================
   16. VIEW 4: MASTER JENIS FASILITAS CRUD (ADMIN)
   ========================================================================== */

function renderFacilitiesTable() {
  const tbody = document.getElementById('fac-table-body');
  const mobileCards = document.getElementById('fac-mobile-cards');
  if (!tbody || !mobileCards) return;

  const q = state.filters.fac.search.trim().toLowerCase();

  const filtered = state.facilities.filter((f) => {
    if (!q) return true;
    return (
      String(f.namaFasilitas || '').toLowerCase().includes(q) ||
      String(f.tarifSatuan ?? '').includes(q)
    );
  });

  if (filtered.length === 0) {
    const emptyMsg =
      state.facilities.length === 0 && !q
        ? 'Belum ada data fasilitas & tarif. Klik + Tambah Fasilitas untuk menambahkan.'
        : 'Tidak ada jenis fasilitas yang sesuai filter.';
    const emptyMobileMsg =
      state.facilities.length === 0 && !q ? 'Belum ada data fasilitas & tarif.' : 'Tidak ada fasilitas.';
    tbody.innerHTML = `
      <tr>
        <td colspan="3" class="py-10 text-center text-slate-400">${emptyMsg}</td>
      </tr>
    `;
    mobileCards.innerHTML = `<div class="py-8 text-center text-slate-400 text-xs">${emptyMobileMsg}</div>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((f) => {
      return `
        <tr class="hover:bg-slate-50/80 transition">
          <td class="py-3 px-4 font-bold text-slate-900">${escapeHtml(f.namaFasilitas)}</td>
          <td class="py-3 px-4 text-right font-extrabold text-slate-900 tabular-nums">${formatRupiah(f.tarifSatuan)}</td>
          <td class="py-3 px-4 text-right whitespace-nowrap">
            <div class="inline-flex items-center gap-1.5">
              <button type="button" data-edit-fac="${escapeHtml(f.id)}" class="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-700 text-xs font-semibold transition">
                Edit
              </button>
              <button type="button" data-delete-fac="${escapeHtml(f.id)}" class="px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition">
                Hapus
              </button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  mobileCards.innerHTML = filtered
    .map((f) => {
      return `
        <div class="rounded-xl border border-slate-200 p-4 space-y-2.5 bg-white">
          <p class="font-bold text-slate-900 text-sm break-words">${escapeHtml(f.namaFasilitas)}</p>
          <p class="text-xs text-slate-600">Tarif Perda: <strong class="text-slate-900">${formatRupiah(f.tarifSatuan)}</strong></p>
          <div class="pt-2 border-t border-slate-100 flex flex-wrap justify-end gap-2">
            <button type="button" data-edit-fac="${escapeHtml(f.id)}" class="px-3 py-1 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold">Edit</button>
            <button type="button" data-delete-fac="${escapeHtml(f.id)}" class="px-3 py-1 rounded-lg bg-rose-50 text-rose-700 text-xs font-bold">Hapus</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function openFacilityModal(facId = null) {
  if (!requireAdmin('mengelola master fasilitas')) return;
  const modal = document.getElementById('modal-facility');
  const titleEl = document.getElementById('modal-facility-title');
  const idInput = document.getElementById('fac-id');
  const namaInput = document.getElementById('fac-nama');
  const tarifInput = document.getElementById('fac-tarif');

  if (!modal || !idInput || !namaInput || !tarifInput) return;

  if (facId) {
    const fac = state.facilities.find((f) => f.id === facId);
    if (!fac) return;
    if (titleEl) titleEl.textContent = 'Edit Fasilitas & Tarif';
    idInput.value = fac.id;
    namaInput.value = fac.namaFasilitas || '';
    tarifInput.value = String(fac.tarifSatuan ?? 0);
  } else {
    if (titleEl) titleEl.textContent = 'Tambah Fasilitas & Tarif';
    idInput.value = '';
    namaInput.value = '';
    tarifInput.value = '';
  }

  modal.classList.remove('hidden');
}

async function handleFacilitySubmit(e) {
  e.preventDefault();
  if (!requireAdmin('menyimpan master fasilitas')) return;

  const id = (document.getElementById('fac-id')?.value || '').trim();
  const namaFasilitas = sanitizePlainText(document.getElementById('fac-nama')?.value || '', { maxLen: 120 });
  const rawTarif = document.getElementById('fac-tarif')?.value ?? '';
  const tarifSatuan = sanitizeNonNegativeNumber(rawTarif, { min: 0, max: 10000000 });
  const existing = id ? state.facilities.find((f) => f.id === id) : null;
  const batasMinimum = Number(existing?.batasMinimum ?? STOCK_LOW_THRESHOLD_LEMBAR);

  if (!namaFasilitas || namaFasilitas.length < 2) {
    showToast('warning', 'Data Belum Lengkap', 'Nama fasilitas minimal 2 karakter yang valid.');
    return;
  }

  if (rawTarif === '' || tarifSatuan === null) {
    showToast('warning', 'Tarif Belum Valid', 'Masukkan tarif satuan dalam Rupiah yang valid (0 - Rp 10.000.000).');
    return;
  }

  const normalizedName = normalizeFacilityName(namaFasilitas);
  const duplicateFac = state.facilities.find(
    (f) => f.id !== id && normalizeFacilityName(f.namaFasilitas) === normalizedName
  );
  if (duplicateFac) {
    showToast('warning', 'Fasilitas Sudah Ada', `Fasilitas "${duplicateFac.namaFasilitas}" sudah terdaftar.`);
    return;
  }

  try {
    state.cloudSeedChecked = true;
    markFacilitiesInitializedLocal();
    state.sync.mutationSeq++;

    if (state.mode === 'cloud') {
      await markFacilitiesInitializedCloud();
      if (id) {
        await updateDoc(doc(db, COL_FACILITIES, id), {
          namaFasilitas,
          tarifSatuan,
          batasMinimum,
          isActive: true
        });
      } else {
        await addDoc(collection(db, COL_FACILITIES), {
          namaFasilitas,
          tarifSatuan,
          batasMinimum,
          isActive: true,
          createdAt: serverTimestamp()
        });
      }
      state.sync.mutationSeq++;
    } else {
      const facs = readLocalArray(LS_FACILITIES_KEY);
      if (id) {
        const idx = facs.findIndex((f) => f.id === id);
        if (idx !== -1) {
          facs[idx] = {
            ...facs[idx],
            namaFasilitas,
            tarifSatuan,
            batasMinimum,
            isActive: true
          };
        }
      } else {
        facs.push({
          id: generateId('fac'),
          namaFasilitas,
          tarifSatuan,
          batasMinimum,
          isActive: true,
          createdAt: new Date().toISOString()
        });
      }
      writeLocalArray(LS_FACILITIES_KEY, facs);
      refreshLocalState();
    }

    await logActivity(
      id ? 'EDIT_FASILITAS' : 'TAMBAH_FASILITAS',
      `Admin ${id ? 'memperbarui' : 'menambahkan'} fasilitas "${namaFasilitas}" (Tarif: ${formatRupiah(tarifSatuan)}).`
    );

    document.getElementById('modal-facility')?.classList.add('hidden');
    showToast('success', 'Fasilitas & Tarif Tersimpan', `Data fasilitas "${namaFasilitas}" telah disimpan.`);
  } catch (err) {
    safeDebugWarn('handleFacilitySubmit', err);
    showToast('error', 'Gagal Menyimpan Fasilitas', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
  }
}

async function handleDeleteFacility(facId) {
  if (!requireAdmin('menghapus fasilitas dan tarif')) return;
  const fac = state.facilities.find((f) => f.id === facId);
  if (!fac) return;

  const confirmed = await showConfirmModal({
    title: 'Hapus Fasilitas & Tarif?',
    message: `Data fasilitas "${fac.namaFasilitas}" (${formatRupiah(fac.tarifSatuan)}) akan dihapus.`,
    confirmText: 'Ya, Hapus',
    variant: 'danger'
  });
  if (!confirmed) return;

  try {
    state.cloudSeedChecked = true;
    markFacilitiesInitializedLocal();
    state.sync.mutationSeq++;

    if (state.mode === 'cloud') {
      await markFacilitiesInitializedCloud();
      await deleteDoc(doc(db, COL_FACILITIES, facId));
      state.sync.mutationSeq++;
      state.facilities = state.facilities.filter((f) => f.id !== facId);
      state.sync.fingerprints.facilities = buildCollectionFingerprint(state.facilities);
      writeLocalArray(LS_FACILITIES_KEY, state.facilities);
      populateFacilitySelects();
      renderFacilitiesTable();
    } else {
      const facs = readLocalArray(LS_FACILITIES_KEY).filter((f) => f.id !== facId);
      writeLocalArray(LS_FACILITIES_KEY, facs);
      refreshLocalState();
    }

    notifyCrossTabSync('facilities');
    await logActivity(
      'HAPUS_FASILITAS',
      `Admin menghapus fasilitas "${fac.namaFasilitas}" (Tarif: ${formatRupiah(fac.tarifSatuan)}).`
    );
    showToast('info', 'Fasilitas Dihapus', `Data "${fac.namaFasilitas}" telah dihapus.`);
  } catch (err) {
    safeDebugWarn('handleDeleteFacility', err);
    showToast('error', 'Gagal Menghapus Fasilitas', getSafeErrorMessage(err, 'Terjadi kesalahan.'));
  }
}

function renderPaginationControls(container, currentPage, totalPages, onPageSelect) {
  if (!container) return;
  container.innerHTML = '';
  if (totalPages <= 1) return;

  const createBtn = (label, targetPage, disabled = false, active = false) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.disabled = disabled;
    btn.textContent = label;
    btn.className = active
      ? 'px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-700 text-white shadow-2xs'
      : 'px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-40';
    if (!disabled && !active) {
      btn.addEventListener('click', () => onPageSelect(targetPage));
    }
    return btn;
  };

  container.appendChild(createBtn('‹ Prev', currentPage - 1, currentPage <= 1));
  for (let p = 1; p <= totalPages; p++) {
    if (p === 1 || p === totalPages || Math.abs(p - currentPage) <= 1) {
      container.appendChild(createBtn(String(p), p, false, p === currentPage));
    }
  }
  container.appendChild(createBtn('Next ›', currentPage + 1, currentPage >= totalPages));
}

/* ==========================================================================
   17. VIEW 6: LAPORAN & CETAK REKAPITULASI PEMASUKAN & PENGELUARAN KARCIS
   ========================================================================== */

const DEFAULT_SIGNATORIES = {
  instansi: 'PEMERINTAH KABUPATEN MALANG — DINAS PEMUDA DAN OLAHRAGA',
  kota: 'Malang',
  mengetahuiJabatan: 'Kepala Dinas Pemuda dan Olahraga',
  mengetahuiNama: 'Drs. H. Ahmad Fauzi, M.Si',
  mengetahuiNip: 'Nomor Induk Pegawai 19750412 200112 1 003',
  pengelolaJabatan: 'Bendahara Penerimaan Pembantu',
  pengelolaNama: 'Siti Aminah, S.E.',
  pengelolaNip: 'Nomor Induk Pegawai 19860819 201001 2 009'
};

function loadSignatories() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(LS_SIGNATORIES_KEY) || '{}') || {};
  } catch {
    saved = {};
  }
  const cfg = { ...DEFAULT_SIGNATORIES, ...saved };

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val || '';
  };
  setVal('sig-instansi', cfg.instansi);
  setVal('sig-kota', cfg.kota);
  setVal('sig-mengetahui-jabatan', cfg.mengetahuiJabatan);
  setVal('sig-mengetahui-nama', cfg.mengetahuiNama);
  setVal('sig-mengetahui-nip', cfg.mengetahuiNip);
  setVal('sig-pengelola-jabatan', cfg.pengelolaJabatan);
  setVal('sig-pengelola-nama', cfg.pengelolaNama);
  setVal('sig-pengelola-nip', cfg.pengelolaNip);

  applySignatoriesToPrintDOM(cfg);
  return cfg;
}

function applySignatoriesToPrintDOM(cfg) {
  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  setTxt('print-kop-instansi', cfg.instansi || DEFAULT_SIGNATORIES.instansi);
  setTxt('print-sig-mengetahui-jabatan', cfg.mengetahuiJabatan || DEFAULT_SIGNATORIES.mengetahuiJabatan);
  setTxt(
    'print-sig-mengetahui-nama',
    cfg.mengetahuiNama ? cfg.mengetahuiNama : '( ................................................ )'
  );
  setTxt('print-sig-mengetahui-nip', cfg.mengetahuiNip || '');
  setTxt('print-sig-kota-tanggal', `${cfg.kota || 'Malang'}, ${formatDateIndo(getTodayISO())}`);
  setTxt('print-sig-pengelola-jabatan', cfg.pengelolaJabatan || DEFAULT_SIGNATORIES.pengelolaJabatan);
  setTxt(
    'print-sig-pengelola-nama',
    cfg.pengelolaNama ? cfg.pengelolaNama : '( ................................................ )'
  );
  setTxt('print-sig-pengelola-nip', cfg.pengelolaNip || '');
}

function saveSignatories(silent = false) {
  if (!silent && !requireAdmin('menyimpan pengaturan kop & penanda tangan')) return DEFAULT_SIGNATORIES;
  const cfg = {
    instansi:
      sanitizePlainText(document.getElementById('sig-instansi')?.value || '', { maxLen: 160 }) ||
      DEFAULT_SIGNATORIES.instansi,
    kota:
      sanitizePlainText(document.getElementById('sig-kota')?.value || '', { maxLen: 60 }) ||
      DEFAULT_SIGNATORIES.kota,
    mengetahuiJabatan:
      sanitizePlainText(document.getElementById('sig-mengetahui-jabatan')?.value || '', { maxLen: 120 }) ||
      DEFAULT_SIGNATORIES.mengetahuiJabatan,
    mengetahuiNama: sanitizePlainText(document.getElementById('sig-mengetahui-nama')?.value || '', { maxLen: 120 }),
    mengetahuiNip: sanitizePlainText(document.getElementById('sig-mengetahui-nip')?.value || '', { maxLen: 80 }),
    pengelolaJabatan:
      sanitizePlainText(document.getElementById('sig-pengelola-jabatan')?.value || '', { maxLen: 120 }) ||
      DEFAULT_SIGNATORIES.pengelolaJabatan,
    pengelolaNama: sanitizePlainText(document.getElementById('sig-pengelola-nama')?.value || '', { maxLen: 120 }),
    pengelolaNip: sanitizePlainText(document.getElementById('sig-pengelola-nip')?.value || '', { maxLen: 80 })
  };

  try {
    localStorage.setItem(LS_SIGNATORIES_KEY, JSON.stringify(cfg));
  } catch (err) {
    safeDebugWarn('saveSignatories:local', err);
  }
  if (state.mode === 'cloud' && isFirebaseConfigured() && state.currentUser?.role === 'admin') {
    setDoc(
      doc(db, COL_SETTINGS, 'signatories'),
      { ...cfg, updatedAt: new Date().toISOString() },
      { merge: true }
    ).catch((err) => {
      safeDebugWarn('saveSignatories:cloud', err);
    });
  }
  applySignatoriesToPrintDOM(cfg);
  if (!silent) {
    showToast('success', 'Pengaturan Cetak Disimpan', 'Blok kop surat dan pejabat penanda tangan telah diperbarui & disinkronkan.');
  }
  return cfg;
}

function getFilteredReportData() {
  const { type, startDate, endDate, facilityId, status } = state.filters.rep;

  // 1. Data Masuk (Penambahan) Karcis sesuai kurun waktu & fasilitas
  const pemasukanList = state.stocks
    .filter((s) => {
      if (s.isReturBatch) return false;
      if (facilityId !== 'ALL' && s.facilityId !== facilityId) return false;
      const sDate = getStockDateISO(s);
      if (startDate && sDate < startDate) return false;
      if (endDate && sDate > endDate) return false;
      return true;
    })
    .slice()
    .sort((a, b) => {
      const dCmp = getStockDateISO(a).localeCompare(getStockDateISO(b));
      if (dCmp !== 0) return dCmp;
      const fCmp = String(a.jenisFasilitas || '').localeCompare(String(b.jenisFasilitas || ''), 'id');
      if (fCmp !== 0) return fCmp;
      return (Number(a.angkaMulai) || 0) - (Number(b.angkaMulai) || 0);
    });

  // 2. Data Pengeluaran Karcis (Distribusi ke Petugas & Realisasi Setoran)
  const pengeluaranList = state.distributions
    .filter((d) => {
      if (facilityId !== 'ALL' && d.facilityId !== facilityId) return false;
      if (status !== 'ALL' && d.statusSetoran !== status) return false;
      if (startDate && String(d.tanggal || '') < startDate) return false;
      if (endDate && String(d.tanggal || '') > endDate) return false;
      return true;
    })
    .slice()
    .sort((a, b) => String(a.tanggal || '').localeCompare(String(b.tanggal || '')));

  return { type, pemasukanList, pengeluaranList };
}

function renderReportView() {
  const { type, pemasukanList, pengeluaranList } = getFilteredReportData();
  const { startDate, endDate, facilityId } = state.filters.rep;

  // Update Judul & Meta Kop Surat
  const kopJudul = document.getElementById('print-kop-judul');
  const kopMeta = document.getElementById('print-kop-meta');
  if (kopJudul) {
    if (type === 'PEMASUKAN') {
      kopJudul.textContent = 'LAPORAN REKAPITULASI MASUK (PENAMBAHAN) KARCIS';
    } else if (type === 'PENGELUARAN') {
      kopJudul.textContent = 'LAPORAN REKAPITULASI KELUAR (PENGELUARAN) KARCIS DAN RETRIBUSI';
    } else {
      kopJudul.textContent = 'LAPORAN REKAPITULASI KELUAR DAN MASUK (PENAMBAHAN) KARCIS';
    }
  }

  const facObj = state.facilities.find((f) => f.id === facilityId);
  const facName = facilityId === 'ALL' ? 'Semua Fasilitas' : facObj?.namaFasilitas || 'Fasilitas Terpilih';
  const periodStr =
    startDate && endDate
      ? `${formatDateIndo(startDate)} sampai dengan ${formatDateIndo(endDate)}`
      : startDate
      ? `Mulai ${formatDateIndo(startDate)}`
      : endDate
      ? `Sampai dengan ${formatDateIndo(endDate)}`
      : 'Semua Tanggal';

  if (kopMeta) {
    kopMeta.textContent = `Tahun Anggaran: ${state.tahun} | Periode: ${periodStr} | Fasilitas: ${facName}`;
  }

  // Toggle Visibilitas Bagian I (Pemasukan) & Bagian II (Pengeluaran)
  const secPemasukan = document.getElementById('rep-section-pemasukan');
  const secPengeluaran = document.getElementById('rep-section-pengeluaran');
  if (secPemasukan) {
    if (type === 'PENGELUARAN') secPemasukan.classList.add('hidden');
    else secPemasukan.classList.remove('hidden');
  }
  if (secPengeluaran) {
    if (type === 'PEMASUKAN') secPengeluaran.classList.add('hidden');
    else secPengeluaran.classList.remove('hidden');
  }

  // Kalkulasi Ringkasan Eksekutif Pemasukan & Pengeluaran
  const totalStokMasuk = pemasukanList.reduce((s, b) => s + (Number(b.totalAwal) || 0), 0);
  const totalStokSisa = pemasukanList.reduce((s, b) => s + (Number(b.sisaStok) || 0), 0);
  const totalPotensiMasuk = pemasukanList.reduce(
    (s, b) => s + (Number(b.totalAwal) || 0) * (Number(b.tarifSatuan) || 0),
    0
  );

  const totalKeluar = pengeluaranList.reduce((s, d) => s + (Number(d.jumlahKeluar) || 0), 0);
  const totalTerjual = pengeluaranList.reduce(
    (s, d) => s + (d.statusSetoran === 'Lunas Setor' ? Number(d.jumlahTerjual) || 0 : 0),
    0
  );
  const totalRetur = pengeluaranList.reduce(
    (s, d) => s + (d.statusSetoran === 'Lunas Setor' ? Number(d.jumlahRetur) || 0 : 0),
    0
  );
  let totalLunas = 0;
  let totalBelum = 0;
  pengeluaranList.forEach((d) => {
    if (d.statusSetoran === 'Lunas Setor') {
      totalLunas += Number(d.totalNominal) || 0;
    } else {
      const heldQty = Math.max(0, (Number(d.jumlahKeluar) || 0) - (Number(d.jumlahRetur) || 0));
      totalBelum += heldQty * (Number(d.tarifSatuan) || 0);
    }
  });
  const totalNominal = totalLunas;

  const dinasMasukStr = formatBendelLembarDinas(totalStokMasuk);
  const dinasKeluarStr = formatBendelLembarDinas(totalKeluar);

  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setTxt('rep-sum-stok-masuk', `${formatNumber(totalStokMasuk)} Lembar`);
  setTxt('rep-sum-stok-masuk-bdl', `${dinasMasukStr} — Sisa Stok: ${formatNumber(totalStokSisa)} Lembar`);
  setTxt('rep-sum-keluar', `${formatNumber(totalKeluar)} Lembar`);
  setTxt('rep-sum-keluar-bdl', dinasKeluarStr);
  setTxt('rep-sum-terjual', `${formatNumber(totalTerjual)} Lembar`);
  setTxt('rep-sum-retur', `Dikembalikan: ${formatNumber(totalRetur)} Lembar`);
  setTxt('rep-sum-nominal', formatRupiah(totalNominal));
  setTxt('rep-sum-lunas', `Lunas Setor: ${formatRupiah(totalLunas)}`);
  setTxt('rep-sum-belum', formatRupiah(totalBelum));
  setTxt('rep-sum-count', `${formatNumber(pengeluaranList.length)} Transaksi Pengeluaran`);

  // Render Tabel I: Rekapitulasi Masuk (Penambahan) Karcis
  const inBody = document.getElementById('rep-pemasukan-body');
  const inFoot = document.getElementById('rep-pemasukan-foot');
  if (inBody && inFoot) {
    if (pemasukanList.length === 0) {
      inBody.innerHTML = `
        <tr>
          <td colspan="10" class="py-6 text-center text-black">Belum ada data masuk (penambahan) karcis pada kurun waktu ini.</td>
        </tr>
      `;
      inFoot.innerHTML = '';
    } else {
      inBody.innerHTML = pemasukanList
        .map((b, idx) => {
          const rangeAwal = formatSeriRange(b.kodeHuruf, b.angkaMulai, b.angkaSampai);
          const volDinas = formatBendelLembarDinas(b.totalAwal);
          const potensi = (Number(b.totalAwal) || 0) * (Number(b.tarifSatuan) || 0);
          const tglMasuk = getStockDateISO(b);
          return `
            <tr class="text-black">
              <td class="py-2 px-2.5 text-center">${idx + 1}</td>
              <td class="py-2 px-2.5 whitespace-nowrap">${formatDateIndo(tglMasuk)}</td>
              <td class="py-2 px-2.5 font-semibold">${escapeHtml(b.jenisFasilitas)}</td>
              <td class="py-2 px-2.5 text-center font-mono-seri font-bold">${escapeHtml(b.kodeHuruf)}</td>
              <td class="py-2 px-2.5 font-mono-seri font-bold">${escapeHtml(rangeAwal)}</td>
              <td class="py-2 px-2.5 text-right tabular-nums font-semibold">${formatNumber(b.totalAwal)} Lembar</td>
              <td class="py-2 px-2.5 text-center tabular-nums">${volDinas}</td>
              <td class="py-2 px-2.5 text-right tabular-nums">${formatNumber(b.sisaStok)} Lembar</td>
              <td class="py-2 px-2.5 text-right tabular-nums">${formatRupiah(b.tarifSatuan)}</td>
              <td class="py-2 px-2.5 text-right tabular-nums font-bold">${formatRupiah(potensi)}</td>
            </tr>
          `;
        })
        .join('');

      inFoot.innerHTML = `
        <tr class="print-total-row border-t-2 border-black bg-neutral-100 font-bold text-xs text-black">
          <td colspan="5" class="py-2.5 px-2.5 text-right uppercase">TOTAL MASUK (PENAMBAHAN) KARCIS:</td>
          <td class="py-2.5 px-2.5 text-right tabular-nums">${formatNumber(totalStokMasuk)} Lembar</td>
          <td class="py-2.5 px-2.5 text-center tabular-nums">${dinasMasukStr}</td>
          <td class="py-2.5 px-2.5 text-right tabular-nums">${formatNumber(totalStokSisa)} Lembar</td>
          <td class="py-2.5 px-2.5 text-right">&mdash;</td>
          <td class="py-2.5 px-2.5 text-right tabular-nums">${formatRupiah(totalPotensiMasuk)}</td>
        </tr>
      `;
    }
  }

  // Render Tabel II: Rekapitulasi Pengeluaran Karcis & Realisasi Setoran Retribusi
  const outBody = document.getElementById('rep-table-body');
  const outFoot = document.getElementById('rep-table-foot');
  const outMobile = document.getElementById('report-mobile-cards');

  if (outBody && outFoot && outMobile) {
    if (pengeluaranList.length === 0) {
      outBody.innerHTML = `
        <tr>
          <td colspan="13" class="py-8 text-center text-black">Belum ada data pengeluaran atau distribusi karcis untuk filter ini.</td>
        </tr>
      `;
      outFoot.innerHTML = '';
      outMobile.innerHTML = `<div class="py-6 text-center text-black text-xs">Tidak ada data pengeluaran karcis.</div>`;
    } else {
      outBody.innerHTML = pengeluaranList
        .map((d, idx) => {
          const isLunas = d.statusSetoran === 'Lunas Setor';
          const dispSeriTerjual = isLunas ? d.seriTerjual || '-' : '-';
          const dispJmlTerjual = isLunas ? Number(d.jumlahTerjual) || 0 : 0;
          const dispNominal = isLunas ? Number(d.totalNominal) || 0 : 0;
          return `
          <tr class="text-black">
            <td class="py-2 px-2 text-center">${idx + 1}</td>
            <td class="py-2 px-2 whitespace-nowrap">${formatDateIndo(d.tanggal)}</td>
            <td class="py-2 px-2 font-semibold">${escapeHtml(d.penerima)}</td>
            <td class="py-2 px-2">${escapeHtml(d.jenisFasilitas)}</td>
            <td class="py-2 px-2 text-right tabular-nums whitespace-nowrap">${formatRupiah(d.tarifSatuan)}</td>
            <td class="py-2 px-2 font-mono-seri font-bold">${escapeHtml(d.seriKeluar)}</td>
            <td class="py-2 px-2 text-right tabular-nums whitespace-nowrap">${formatNumber(d.jumlahKeluar)} Lembar</td>
            <td class="py-2 px-2 font-mono-seri">${escapeHtml(dispSeriTerjual)}</td>
            <td class="py-2 px-2 text-right tabular-nums font-bold whitespace-nowrap">${formatNumber(dispJmlTerjual)} Lembar</td>
            <td class="py-2 px-2 font-mono-seri">${escapeHtml(d.seriRetur || '-')}</td>
            <td class="py-2 px-2 text-right tabular-nums whitespace-nowrap">${formatNumber(d.jumlahRetur || 0)} Lembar</td>
            <td class="py-2 px-2 text-right tabular-nums font-bold whitespace-nowrap">${formatRupiah(dispNominal)}</td>
            <td class="py-2 px-2 text-center font-semibold whitespace-nowrap">${escapeHtml(d.statusSetoran)}</td>
          </tr>
        `;
        })
        .join('');

      outFoot.innerHTML = `
        <tr class="print-total-row border-t-2 border-black bg-neutral-100 font-bold text-xs text-black">
          <td colspan="6" class="py-2.5 px-2.5 text-right uppercase">JUMLAH KESELURUHAN PENGELUARAN DAN RETRIBUSI:</td>
          <td class="py-2.5 px-2 text-right tabular-nums whitespace-nowrap">${formatNumber(totalKeluar)} Lembar</td>
          <td class="py-2.5 px-2 text-right">&mdash;</td>
          <td class="py-2.5 px-2 text-right tabular-nums whitespace-nowrap">${formatNumber(totalTerjual)} Lembar</td>
          <td class="py-2.5 px-2 text-right">&mdash;</td>
          <td class="py-2.5 px-2 text-right tabular-nums whitespace-nowrap">${formatNumber(totalRetur)} Lembar</td>
          <td class="py-2.5 px-2 text-right tabular-nums whitespace-nowrap">${formatRupiah(totalNominal)}</td>
          <td class="py-2.5 px-2 text-center text-[10px]">Lunas Setor: ${formatRupiah(totalLunas)}</td>
        </tr>
      `;

      outMobile.innerHTML = pengeluaranList
        .map((d, idx) => {
          const isLunas = d.statusSetoran === 'Lunas Setor';
          const dispJmlTerjual = isLunas ? Number(d.jumlahTerjual) || 0 : 0;
          const dispNominal = isLunas ? Number(d.totalNominal) || 0 : 0;
          return `
          <div class="rounded-xl border border-black p-3.5 space-y-1.5 bg-white text-black">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-bold text-black text-xs">Nomor ${idx + 1} — ${escapeHtml(d.penerima)}</span>
              <span class="text-[11px] font-bold text-black">${formatRupiah(dispNominal)}</span>
            </div>
            <p class="text-xs text-black">${formatDateIndo(d.tanggal)} — ${escapeHtml(d.jenisFasilitas)}</p>
            <p class="text-[11px] font-mono-seri text-black break-words">Keluar: ${escapeHtml(d.seriKeluar)} (${formatNumber(d.jumlahKeluar)} Lembar) | Terpakai: ${formatNumber(dispJmlTerjual)} Lembar | Dikembalikan: ${formatNumber(d.jumlahRetur || 0)} Lembar | Status: ${escapeHtml(d.statusSetoran)}</p>
          </div>
        `;
        })
        .join('');
    }
  }
}

function handlePrintReport() {
  saveSignatories(true);
  renderReportView();
  if (typeof window !== 'undefined' && window.AndroidBridge && typeof window.AndroidBridge.printPage === 'function') {
    window.AndroidBridge.printPage(`Laporan_SI_KARCIS_TA_${state.tahun}`);
  } else {
    window.print();
  }
}

function handleExportExcel() {
  if (typeof window.XLSX === 'undefined') {
    showToast('error', 'Pustaka SheetJS Belum Siap', 'Pastikan koneksi internet aktif untuk memuat modul ekspor Excel.');
    return;
  }

  saveSignatories(true);
  const { type, pemasukanList, pengeluaranList } = getFilteredReportData();
  const wb = window.XLSX.utils.book_new();

  // Sheet 1: Rekapitulasi Masuk (Penambahan) Karcis
  if (type === 'ALL' || type === 'PEMASUKAN') {
    const inRows = pemasukanList.map((b, idx) => ({
      Nomor: idx + 1,
      Tanggal: formatDateIndo(getStockDateISO(b)),
      'Tahun Anggaran': b.tahun,
      'Jenis Fasilitas': b.jenisFasilitas,
      'Kode Seri': b.kodeHuruf,
      'Rentang Nomor Seri Masuk': formatSeriRange(b.kodeHuruf, b.angkaMulai, b.angkaSampai),
      'Jumlah Masuk (Lembar)': Number(b.totalAwal) || 0,
      'Volume (Bendel dan Lembar)': formatBendelLembarDinas(b.totalAwal),
      'Sisa Saat Ini (Lembar)': Number(b.sisaStok) || 0,
      'Posisi Seri Sisa':
        Number(b.sisaStok) > 0
          ? formatSeriRange(b.kodeHuruf, b.angkaSisaMulai, b.angkaSampai)
          : 'HABIS',
      'Tarif Satuan (Rp)': Number(b.tarifSatuan) || 0,
      'Nilai Potensi (Rp)': (Number(b.totalAwal) || 0) * (Number(b.tarifSatuan) || 0)
    }));

    const wsIn = window.XLSX.utils.json_to_sheet(
      inRows.length > 0 ? inRows : [{ Keterangan: 'Tidak ada data masuk (penambahan) karcis pada kurun waktu ini' }]
    );
    window.XLSX.utils.book_append_sheet(wb, wsIn, 'Masuk Karcis');
  }

  // Sheet 2: Rekapitulasi Pengeluaran Karcis & Setoran
  if (type === 'ALL' || type === 'PENGELUARAN') {
    const outRows = pengeluaranList.map((d, idx) => ({
      Nomor: idx + 1,
      Tanggal: formatDateIndo(d.tanggal),
      'Petugas Penerima': d.penerima,
      'Jenis Fasilitas': d.jenisFasilitas,
      'Tarif Satuan (Rp)': Number(d.tarifSatuan) || 0,
      'Nomor Seri Keluar': d.seriKeluar,
      'Jumlah Keluar (Lembar)': Number(d.jumlahKeluar) || 0,
      'Nomor Seri Terpakai': d.seriTerjual,
      'Jumlah Terpakai (Lembar)': Number(d.jumlahTerjual) || 0,
      'Nomor Seri Dikembalikan': d.seriRetur || '-',
      'Jumlah Dikembalikan (Lembar)': Number(d.jumlahRetur) || 0,
      'Total Nominal Setoran (Rp)': Number(d.totalNominal) || 0,
      'Status Setoran': d.statusSetoran,
      Keterangan: d.catatan || ''
    }));

    const wsOut = window.XLSX.utils.json_to_sheet(
      outRows.length > 0 ? outRows : [{ Keterangan: 'Tidak ada data pengeluaran karcis' }]
    );
    window.XLSX.utils.book_append_sheet(wb, wsOut, 'Pengeluaran & Retribusi');
  }

  const fileName = `Rekapitulasi_Karcis_TA_${state.tahun}_${getTodayISO()}.xlsx`;
  if (typeof window !== 'undefined' && window.AndroidBridge && typeof window.AndroidBridge.saveBase64File === 'function') {
    const b64 = window.XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
    window.AndroidBridge.saveBase64File(
      fileName,
      b64,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    showToast('success', 'File Excel Siap Dibagikan', `File ${fileName} berhasil diekspor di Android.`);
  } else {
    window.XLSX.writeFile(wb, fileName);
    showToast('success', 'File Excel Berhasil Diunduh', `Laporan disimpan sebagai ${fileName}.`);
  }
}

/* ==========================================================================
   18. EVENT LISTENERS & INISIALISASI APLIKASI
   ========================================================================== */

function bindEvents() {
  // Sidebar Mobile Toggle
  document.getElementById('btn-open-sidebar')?.addEventListener('click', openMobileSidebar);
  document.getElementById('btn-close-sidebar')?.addEventListener('click', closeMobileSidebar);
  document.getElementById('mobile-sidebar-backdrop')?.addEventListener('click', closeMobileSidebar);

  // Navigasi Sidebar
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-nav');
      if (target) switchView(target);
    });
  });

  // Delegated Click Handler untuk tombol dinamis di seluruh halaman
  document.addEventListener('click', (e) => {
    const jumpBtn = e.target.closest('[data-jump-nav]');
    if (jumpBtn) {
      switchView(jumpBtn.getAttribute('data-jump-nav'));
      return;
    }

    const approveUserBtn = e.target.closest('[data-user-approve]');
    if (approveUserBtn) {
      handleUserStatusDecision(approveUserBtn.getAttribute('data-user-approve'), 'approved');
      return;
    }

    const facUserBtn = e.target.closest('[data-user-facilities]');
    if (facUserBtn) {
      openUserFacilitiesModal(facUserBtn.getAttribute('data-user-facilities'), false);
      return;
    }

    const rejectUserBtn = e.target.closest('[data-user-reject]');
    if (rejectUserBtn) {
      handleUserStatusDecision(rejectUserBtn.getAttribute('data-user-reject'), 'rejected');
      return;
    }

    const delUserBtn = e.target.closest('[data-user-delete]');
    if (delUserBtn) {
      handleDeleteUser(delUserBtn.getAttribute('data-user-delete'));
      return;
    }

    const openNotifBtn = e.target.closest('[data-open-notifications]');
    if (openNotifBtn) {
      openNotificationsModal();
      return;
    }

    const approveReturReqBtn = e.target.closest('[data-retur-req-approve]');
    if (approveReturReqBtn) {
      handleApproveReturRequest(approveReturReqBtn.getAttribute('data-retur-req-approve'));
      return;
    }

    const approveReqBtn = e.target.closest('[data-req-approve]');
    if (approveReqBtn) {
      openApproveRequestModal(approveReqBtn.getAttribute('data-req-approve'));
      return;
    }

    const rejectReqBtn = e.target.closest('[data-req-reject]');
    if (rejectReqBtn) {
      openRejectRequestModal(rejectReqBtn.getAttribute('data-req-reject'));
      return;
    }

    const openReturBtn = e.target.closest('[data-open-retur]');
    if (openReturBtn) {
      openReturModal(openReturBtn.getAttribute('data-open-retur'));
      return;
    }

    const delDistBtn = e.target.closest('[data-delete-dist]');
    if (delDistBtn) {
      handleDeleteDistribusi(delDistBtn.getAttribute('data-delete-dist'));
      return;
    }

    const editStokBtn = e.target.closest('[data-edit-stok]');
    if (editStokBtn) {
      openEditStockModal(editStokBtn.getAttribute('data-edit-stok'));
      return;
    }

    const delStokBtn = e.target.closest('[data-delete-stok]');
    if (delStokBtn) {
      handleDeleteStockBatch(delStokBtn.getAttribute('data-delete-stok'));
      return;
    }

    const prefillLowBtn = e.target.closest('[data-prefill-stok-name]');
    if (prefillLowBtn) {
      prefillStockForm({
        namaFasilitas: prefillLowBtn.getAttribute('data-prefill-stok-name') || '',
        kodeHuruf: prefillLowBtn.getAttribute('data-prefill-stok-kode') || '',
        tarifSatuan: Number(prefillLowBtn.getAttribute('data-prefill-stok-tarif') || 0)
      });
      return;
    }

    const editFacBtn = e.target.closest('[data-edit-fac]');
    if (editFacBtn) {
      openFacilityModal(editFacBtn.getAttribute('data-edit-fac'));
      return;
    }

    const delFacBtn = e.target.closest('[data-delete-fac]');
    if (delFacBtn) {
      handleDeleteFacility(delFacBtn.getAttribute('data-delete-fac'));
      return;
    }

    const delLogBtn = e.target.closest('[data-delete-log]');
    if (delLogBtn) {
      handleDeleteLogs(delLogBtn.getAttribute('data-delete-log'));
      return;
    }
  });

  // Tahun Anggaran Selector
  const tahunSelect = document.getElementById('select-tahun-anggaran');
  if (tahunSelect) {
    tahunSelect.value = state.tahun;
    tahunSelect.addEventListener('change', () => {
      state.tahun = tahunSelect.value;
      localStorage.setItem(LS_TAHUN_KEY, state.tahun);
      attachRealtimeListeners();
      showToast('info', `Tahun Anggaran ${state.tahun}`, `Menampilkan data karcis untuk Tahun Anggaran ${state.tahun}.`);
    });
  }

  // Tombol Sinkronisasi Cloud Langsung (Desktop & Android)
  document.getElementById('btn-manual-cloud-sync')?.addEventListener('click', async () => {
    const icon = document.getElementById('icon-manual-cloud-sync');
    if (icon) icon.classList.add('animate-spin');
    try {
      if (isFirebaseConfigured()) {
        if (state.mode !== 'cloud') {
          state.mode = 'cloud';
          attachRealtimeListeners();
        }
        await syncCloudDataSilently(true);
        showToast('success', 'Data Tersinkronisasi', 'Data Desktop & Aplikasi Android telah diperbarui dari Cloud.');
      } else {
        refreshLocalState();
        showToast('info', 'Data Lokal Diperbarui', 'Status data lokal telah disegarkan.');
      }
    } finally {
      setTimeout(() => {
        if (icon) icon.classList.remove('animate-spin');
      }, 450);
    }
  });

  // Tombol Lonceng Pemberitahuan Admin di Topbar
  document.getElementById('btn-topbar-lowstock')?.addEventListener('click', openNotificationsModal);
  document.getElementById('btn-close-notifications-modal')?.addEventListener('click', () => {
    document.getElementById('modal-notifications')?.classList.add('hidden');
  });
  document.getElementById('modal-notifications')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-notifications') {
      e.currentTarget.classList.add('hidden');
    }
  });
  document.getElementById('btn-notif-tab-all')?.addEventListener('click', () => {
    state.filters.notifTab = 'ALL';
    renderAdminRequestsQueue();
  });
  document.getElementById('btn-notif-tab-req')?.addEventListener('click', () => {
    state.filters.notifTab = 'PERMINTAAN';
    renderAdminRequestsQueue();
  });
  document.getElementById('btn-notif-tab-retur')?.addEventListener('click', () => {
    state.filters.notifTab = 'RETUR';
    renderAdminRequestsQueue();
  });

  // Tombol Logout
  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    const ok = await showConfirmModal({
      title: 'Keluar dari SI-KARCIS?',
      message: 'Sesi Anda akan diakhiri dan Anda akan kembali ke halaman masuk.',
      confirmText: 'Ya, Keluar',
      variant: 'danger'
    });
    if (!ok) return;

    detachAllListeners();
    if (state.mode === 'cloud' && auth) {
      try {
        await signOut(auth);
      } catch (err) {
        safeDebugWarn('logout:signOut', err);
      }
    }
    localStorage.removeItem(LS_SESSION_KEY);
    window.location.replace('./index.html');
  });

  // Proteksi rute jika user mengubah hash URL secara manual
  window.addEventListener('hashchange', () => {
    const reqView = getRequestedRouteView();
    if (!reqView) return;
    if (state.currentUser?.role !== 'admin' && reqView !== 'portal-user') {
      switchView('portal-user');
      try {
        history.replaceState(null, '', location.pathname + location.search);
      } catch {}
    } else if (state.currentUser?.role === 'admin' && VIEW_METADATA[reqView]) {
      switchView(reqView);
    }
  });

  // Toggle Mode Grafik Komposisi
  const btnDoughnut = document.getElementById('btn-chart-mode-doughnut');
  const btnBar = document.getElementById('btn-chart-mode-bar');
  btnDoughnut?.addEventListener('click', () => {
    state.compositionChartMode = 'doughnut';
    btnDoughnut.className = 'px-2.5 py-1 rounded-lg bg-white text-slate-900 shadow-2xs transition';
    if (btnBar) btnBar.className = 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 transition';
    updateCharts();
  });
  btnBar?.addEventListener('click', () => {
    state.compositionChartMode = 'bar';
    btnBar.className = 'px-2.5 py-1 rounded-lg bg-white text-slate-900 shadow-2xs transition';
    if (btnDoughnut) btnDoughnut.className = 'px-2.5 py-1 rounded-lg text-slate-600 hover:text-slate-900 transition';
    updateCharts();
  });

  // Modal Konfirmasi
  document.getElementById('btn-confirm-ok')?.addEventListener('click', () => closeConfirmModal(true));
  document.getElementById('btn-confirm-cancel')?.addEventListener('click', () => closeConfirmModal(false));

  // Modal Riwayat Aktivitas (termasuk checklist & hapus persatuan)
  const openLogsModal = () => {
    renderAuditLogsUI();
    document.getElementById('modal-logs')?.classList.remove('hidden');
  };
  document.getElementById('btn-open-audit-modal')?.addEventListener('click', openLogsModal);
  document.getElementById('btn-dashboard-all-logs')?.addEventListener('click', openLogsModal);
  document.getElementById('btn-close-logs-modal')?.addEventListener('click', () => {
    document.getElementById('modal-logs')?.classList.add('hidden');
  });
  document.getElementById('filter-logs-month')?.addEventListener('change', (e) => {
    const val = e.target.value || 'ALL';
    state.filters.logsMonth = val;
    state.filters.logsPeriodMode = val === 'ALL' ? 'YEAR' : 'MONTH';
    renderAuditLogsUI();
  });
  document.getElementById('filter-logs-search')?.addEventListener('input', (e) => {
    state.filters.logsSearch = e.target.value || '';
    renderAuditLogsUI();
  });
  document.getElementById('modal-logs-body')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-log-checkbox]');
    if (!cb) return;
    const logId = cb.getAttribute('data-log-checkbox');
    if (!logId) return;
    if (cb.checked) {
      state.selectedLogIds.add(logId);
    } else {
      state.selectedLogIds.delete(logId);
    }
    const row = cb.closest('div.py-3');
    if (row) {
      row.classList.toggle('bg-rose-50/40', cb.checked);
    }
    updateLogsSelectionUI();
  });
  document.getElementById('btn-clear-log-selection')?.addEventListener('click', () => {
    state.selectedLogIds.clear();
    renderAuditLogsUI();
  });
  document.getElementById('btn-delete-selected-logs')?.addEventListener('click', () => {
    handleDeleteLogs(Array.from(state.selectedLogIds));
  });
  document.getElementById('btn-delete-all-logs')?.addEventListener('click', () => {
    const { filtered } = getFilteredAuditLogs();
    handleDeleteLogs(
      filtered.map((l) => l.id),
      { deleteAll: true }
    );
  });

  // Modal Persetujuan & Penolakan Permintaan Karcis (Admin)
  document.getElementById('approve-req-stock')?.addEventListener('change', updateApproveRequestModalPreview);
  document.getElementById('form-approve-request')?.addEventListener('submit', handleApproveRequestSubmit);
  document.getElementById('btn-close-approve-modal')?.addEventListener('click', () => {
    document.getElementById('modal-approve-request')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-approve-modal')?.addEventListener('click', () => {
    document.getElementById('modal-approve-request')?.classList.add('hidden');
  });

  document.getElementById('form-reject-request')?.addEventListener('submit', handleRejectRequestSubmit);
  document.getElementById('btn-close-reject-modal')?.addEventListener('click', () => {
    document.getElementById('modal-reject-request')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-reject-modal')?.addEventListener('click', () => {
    document.getElementById('modal-reject-request')?.classList.add('hidden');
  });

  // Form Pengajuan Permintaan Karcis (Oleh User)
  const reqDateInput = document.getElementById('req-tanggal');
  if (reqDateInput && !reqDateInput.value) reqDateInput.value = getTodayISO();
  document.getElementById('req-facility')?.addEventListener('change', updateUserRequestPreview);
  document.getElementById('req-jumlah')?.addEventListener('input', updateUserRequestPreview);
  document.getElementById('form-user-request')?.addEventListener('submit', handleUserRequestSubmit);

  // Form Pengembalian Karcis Langsung dari Petugas ke Admin
  document.getElementById('user-retur-batch')?.addEventListener('change', updateUserDirectReturPreview);
  document.getElementById('user-retur-jumlah-input')?.addEventListener('input', updateUserDirectReturPreview);
  document.getElementById('form-user-retur-direct')?.addEventListener('submit', handleUserDirectReturSubmit);

  // Form Pengeluaran Langsung (Oleh Admin)
  const distDateInput = document.getElementById('dist-tanggal');
  if (distDateInput && !distDateInput.value) distDateInput.value = getTodayISO();
  document.getElementById('dist-facility')?.addEventListener('change', populateDistStockSelect);
  document.getElementById('dist-stock')?.addEventListener('change', renderDistribusiLivePreview);
  document.getElementById('dist-jumlah')?.addEventListener('input', renderDistribusiLivePreview);
  document.getElementById('form-distribusi')?.addEventListener('submit', handleDistribusiSubmit);
  document.getElementById('btn-reset-distribusi')?.addEventListener('click', () => {
    setTimeout(() => {
      if (distDateInput) distDateInput.value = getTodayISO();
      populateDistStockSelect();
    }, 10);
  });

  // Filter Tabel Distribusi (termasuk Riwayat Bulanan & 1 Tahun Penuh)
  document.getElementById('btn-dist-mode-month')?.addEventListener('click', () => {
    state.filters.dist.periodMode = 'MONTH';
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('btn-dist-mode-year')?.addEventListener('click', () => {
    state.filters.dist.periodMode = 'YEAR';
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('filter-dist-month')?.addEventListener('change', (e) => {
    state.filters.dist.month = e.target.value;
    state.filters.dist.periodMode = 'MONTH';
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('filter-dist-search')?.addEventListener('input', (e) => {
    state.filters.dist.search = e.target.value || '';
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('filter-dist-facility')?.addEventListener('change', (e) => {
    state.filters.dist.facilityId = e.target.value;
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('filter-dist-status')?.addEventListener('change', (e) => {
    state.filters.dist.status = e.target.value;
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });
  document.getElementById('filter-dist-perpage')?.addEventListener('change', (e) => {
    state.filters.dist.perPage = parseInt(e.target.value, 10) || 10;
    state.filters.dist.page = 1;
    renderDistribusiTable();
  });

  // Modal Retur / Pengembalian Sisa Seri
  document.getElementById('retur-jumlah')?.addEventListener('input', updateReturModalPreview);
  document.getElementById('form-retur')?.addEventListener('submit', handleReturSubmit);
  document.getElementById('btn-close-retur-modal')?.addEventListener('click', () => {
    document.getElementById('modal-retur')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-retur-modal')?.addEventListener('click', () => {
    document.getElementById('modal-retur')?.classList.add('hidden');
  });

  // Form Gudang Stok (Admin: pilih fasilitas dari Fasilitas & Tarif, input kode seri & penomoran manual)
  document.getElementById('stok-facility')?.addEventListener('change', () => {
    handleStokFacilitySelectChange({ forceSuggest: true });
  });
  document.getElementById('stok-kode')?.addEventListener('input', (e) => {
    const val = (e.target.value || '').trim();
    if (val === '') {
      delete e.target.dataset.manualEdited;
      delete e.target.dataset.autofilled;
    } else {
      e.target.dataset.manualEdited = 'true';
      delete e.target.dataset.autofilled;
    }
    const mulaiInp = document.getElementById('stok-mulai');
    if (mulaiInp && (!mulaiInp.value || (!mulaiInp.dataset.manualEdited && mulaiInp.dataset.autofilled === 'true'))) {
      suggestNextStockSerial();
      return;
    }
    renderStokSummaryAndPreview();
  });
  document.getElementById('stok-mulai')?.addEventListener('input', (e) => {
    delete e.target.dataset.autofilled;
    e.target.dataset.manualEdited = 'true';
    renderStokSummaryAndPreview();
  });
  document.getElementById('stok-sampai')?.addEventListener('input', (e) => {
    delete e.target.dataset.autofilled;
    e.target.dataset.manualEdited = 'true';
    renderStokSummaryAndPreview();
  });
  document.getElementById('btn-stok-suggest-next')?.addEventListener('click', suggestNextStockSerial);
  document.getElementById('form-stok')?.addEventListener('submit', handleStokSubmit);
  document.getElementById('btn-reset-stok')?.addEventListener('click', () => {
    setTimeout(() => {
      resetStokFormHelperState();
      renderStokSummaryAndPreview();
    }, 10);
  });

  // Filter Tabel Stok
  document.getElementById('filter-stok-search')?.addEventListener('input', (e) => {
    state.filters.stok.search = e.target.value || '';
    state.filters.stok.page = 1;
    renderStokTable();
  });
  document.getElementById('filter-stok-facility')?.addEventListener('change', (e) => {
    state.filters.stok.facilityId = e.target.value;
    state.filters.stok.page = 1;
    renderStokTable();
  });
  document.getElementById('filter-stok-status')?.addEventListener('change', (e) => {
    state.filters.stok.status = e.target.value;
    state.filters.stok.page = 1;
    renderStokTable();
  });
  document.getElementById('filter-stok-perpage')?.addEventListener('change', (e) => {
    state.filters.stok.perPage = parseInt(e.target.value, 10) || 10;
    state.filters.stok.page = 1;
    renderStokTable();
  });

  // Modal Edit Stok Gudang (Admin)
  document.getElementById('form-edit-stock')?.addEventListener('submit', handleEditStockSubmit);
  document.getElementById('btn-close-edit-stock-modal')?.addEventListener('click', () => {
    document.getElementById('modal-edit-stock')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-edit-stock')?.addEventListener('click', () => {
    document.getElementById('modal-edit-stock')?.classList.add('hidden');
  });
  ['edit-stok-facility', 'edit-stok-kode', 'edit-stok-mulai', 'edit-stok-sampai'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener(id === 'edit-stok-facility' ? 'change' : 'input', updateEditStockPreview);
    }
  });

  // Master Fasilitas (Admin)
  document.getElementById('btn-add-facility')?.addEventListener('click', () => openFacilityModal(null));
  document.getElementById('form-facility')?.addEventListener('submit', handleFacilitySubmit);
  document.getElementById('btn-close-facility-modal')?.addEventListener('click', () => {
    document.getElementById('modal-facility')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-facility-modal')?.addEventListener('click', () => {
    document.getElementById('modal-facility')?.classList.add('hidden');
  });
  document.getElementById('filter-fac-search')?.addEventListener('input', (e) => {
    state.filters.fac.search = e.target.value || '';
    renderFacilitiesTable();
  });

  // Kelola Akun User & Penugasan Fasilitas (Admin)
  document.getElementById('btn-admin-add-user')?.addEventListener('click', openAdminCreateUserModal);
  document.getElementById('form-admin-create-user')?.addEventListener('submit', handleAdminCreateUserSubmit);
  document.getElementById('btn-close-admin-create-user')?.addEventListener('click', () => {
    document.getElementById('modal-admin-create-user')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-admin-create-user')?.addEventListener('click', () => {
    document.getElementById('modal-admin-create-user')?.classList.add('hidden');
  });

  document.getElementById('form-user-facilities')?.addEventListener('submit', handleUserFacilitiesSubmit);
  document.getElementById('btn-close-user-fac-modal')?.addEventListener('click', () => {
    document.getElementById('modal-user-facilities')?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-user-fac-modal')?.addEventListener('click', () => {
    document.getElementById('modal-user-facilities')?.classList.add('hidden');
  });

  document.getElementById('filter-users-search')?.addEventListener('input', (e) => {
    state.filters.users.search = e.target.value || '';
    renderUsersView();
  });
  document.getElementById('filter-users-status')?.addEventListener('change', (e) => {
    state.filters.users.status = e.target.value;
    renderUsersView();
  });

  // Filter Laporan & Cetak Rekapitulasi Pemasukan / Pengeluaran
  document.getElementById('rep-type')?.addEventListener('change', (e) => {
    state.filters.rep.type = e.target.value;
    renderReportView();
  });
  document.getElementById('rep-start-date')?.addEventListener('change', (e) => {
    state.filters.rep.startDate = e.target.value || '';
    renderReportView();
  });
  document.getElementById('rep-end-date')?.addEventListener('change', (e) => {
    state.filters.rep.endDate = e.target.value || '';
    renderReportView();
  });
  document.getElementById('rep-facility')?.addEventListener('change', (e) => {
    state.filters.rep.facilityId = e.target.value;
    renderReportView();
  });
  document.getElementById('rep-status')?.addEventListener('change', (e) => {
    state.filters.rep.status = e.target.value;
    renderReportView();
  });

  document.getElementById('rep-month-preset')?.addEventListener('change', (e) => {
    const mVal = e.target.value;
    if (!mVal) return;
    const y = state.tahun || String(new Date().getFullYear());
    const mNum = parseInt(mVal, 10);
    const lastDay = new Date(Number(y), mNum, 0).getDate();
    const start = `${y}-${mVal}-01`;
    const end = `${y}-${mVal}-${String(lastDay).padStart(2, '0')}`;
    state.filters.rep.startDate = start;
    state.filters.rep.endDate = end;
    const sEl = document.getElementById('rep-start-date');
    const eEl = document.getElementById('rep-end-date');
    if (sEl) sEl.value = start;
    if (eEl) eEl.value = end;
    renderReportView();
  });

  document.getElementById('btn-rep-range-month')?.addEventListener('click', () => {
    const now = new Date();
    const y = state.tahun || String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const lastDay = new Date(Number(y), now.getMonth() + 1, 0).getDate();
    const start = `${y}-${m}-01`;
    const end = `${y}-${m}-${String(lastDay).padStart(2, '0')}`;
    state.filters.rep.startDate = start;
    state.filters.rep.endDate = end;
    const sEl = document.getElementById('rep-start-date');
    const eEl = document.getElementById('rep-end-date');
    const mPreset = document.getElementById('rep-month-preset');
    if (sEl) sEl.value = start;
    if (eEl) eEl.value = end;
    if (mPreset) mPreset.value = m;
    renderReportView();
  });

  document.getElementById('btn-rep-range-year')?.addEventListener('click', () => {
    const start = `${state.tahun}-01-01`;
    const end = `${state.tahun}-12-31`;
    state.filters.rep.startDate = start;
    state.filters.rep.endDate = end;
    const sEl = document.getElementById('rep-start-date');
    const eEl = document.getElementById('rep-end-date');
    const mPreset = document.getElementById('rep-month-preset');
    if (sEl) sEl.value = start;
    if (eEl) eEl.value = end;
    if (mPreset) mPreset.value = '';
    renderReportView();
  });

  document.getElementById('btn-rep-range-clear')?.addEventListener('click', () => {
    state.filters.rep.startDate = '';
    state.filters.rep.endDate = '';
    const sEl = document.getElementById('rep-start-date');
    const eEl = document.getElementById('rep-end-date');
    const mPreset = document.getElementById('rep-month-preset');
    if (sEl) sEl.value = '';
    if (eEl) eEl.value = '';
    if (mPreset) mPreset.value = '';
    renderReportView();
  });

  document.getElementById('btn-save-signatories')?.addEventListener('click', () => saveSignatories(false));
  document.getElementById('btn-print-report')?.addEventListener('click', handlePrintReport);
  document.getElementById('btn-export-excel')?.addEventListener('click', handleExportExcel);

  // Sinkronisasi antar-tab jika menggunakan mode lokal
  window.addEventListener('storage', () => {
    if (state.mode === 'local') {
      refreshLocalState();
    }
  });
}

function setupAndroidNativeAndPwaDashboard() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const isAndroidNative = Boolean(
    window.AndroidBridge || /SIKarcisAndroid/i.test(navigator.userAgent || '')
  );
  const dlSidebarBtn = document.getElementById('btn-download-apk-sidebar');

  if (isAndroidNative && dlSidebarBtn) {
    dlSidebarBtn.classList.add('hidden');
  }
  if (isAndroidNative && 'serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => r.unregister())).catch(() => {});
  }

  // Handler Tombol Back Hardware Android
  window.sikarcisHandleBackPress = function () {
    const modalIds = [
      'modal-confirm',
      'modal-approve-request',
      'modal-reject-request',
      'modal-notifications',
      'modal-logs',
      'modal-facility',
      'modal-edit-stock',
      'modal-user-facilities',
      'modal-admin-create-user',
      'modal-retur'
    ];
    for (const id of modalIds) {
      const m = document.getElementById(id);
      if (m && !m.classList.contains('hidden')) {
        if (id === 'modal-confirm') {
          closeConfirmModal(false);
        } else {
          m.classList.add('hidden');
        }
        return true;
      }
    }

    const sidebar = document.getElementById('sidebar');
    if (sidebar && !sidebar.classList.contains('-translate-x-full')) {
      closeMobileSidebar();
      return true;
    }

    if (state.currentUser?.role === 'admin' && state.activeView !== 'dashboard') {
      switchView('dashboard');
      return true;
    }

    return false;
  };

  if (
    !isAndroidNative &&
    'serviceWorker' in navigator &&
    location.protocol.startsWith('http') &&
    location.hostname !== 'appassets.androidplatform.net'
  ) {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .catch(() => {});
  }
}

function withTimeout(promise, ms, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(createSafeUserError(`Koneksi ${label} melebihi batas waktu.`, 'unavailable')), ms)
    )
  ]);
}

function showAuthGuardError(message) {
  const guard = document.getElementById('auth-guard-screen');
  if (!guard) return;
  guard.innerHTML = `
    <div class="max-w-sm w-full rounded-2xl bg-slate-800 border border-slate-700 p-6 text-center space-y-4 shadow-xl">
      <p class="text-sm font-bold text-rose-300">Gagal Memverifikasi Sesi</p>
      <p class="text-xs text-slate-300 leading-relaxed"></p>
      <div class="flex items-center justify-center gap-2.5 pt-1">
        <button type="button" id="btn-guard-retry" class="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold">Coba Lagi</button>
        <button type="button" id="btn-guard-login" class="px-4 py-2 rounded-xl bg-slate-700 hover:bg-slate-600 text-slate-200 text-xs font-semibold">Ke Halaman Login</button>
      </div>
    </div>
  `;
  const msgEl = guard.querySelector('p.text-slate-300');
  if (msgEl) msgEl.textContent = sanitizePlainText(message, { maxLen: 340 });
  guard.querySelector('#btn-guard-retry')?.addEventListener('click', () => window.location.reload());
  guard.querySelector('#btn-guard-login')?.addEventListener('click', () => {
    localStorage.removeItem(LS_SESSION_KEY);
    window.location.replace('./index.html');
  });
}

function waitForFirebaseAuthUser(timeoutMs = 6000) {
  if (!auth) return Promise.resolve(null);
  if (auth.currentUser) return Promise.resolve(auth.currentUser);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          unsub();
        } catch {
          // ignore
        }
        resolve(auth.currentUser || null);
      }
    }, timeoutMs);

    const unsub = onAuthStateChanged(auth, (fbUser) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(fbUser || null);
    });
  });
}

async function initAuthAndBoot() {
  if (typeof document === 'undefined') return;

  try {
    setupAndroidNativeAndPwaDashboard();
    loadSignatories();
    bindEvents();
  } catch (initErr) {
    safeDebugWarn('initAuthAndBoot:setup', initErr);
  }

  async function bootWithSession() {
    // Jika Firebase Cloud aktif, WAJIB verifikasi token autentikasi Firebase & dokumen profil user
    if (isFirebaseConfigured() && auth && db) {
      try {
        const fbUser = await waitForFirebaseAuthUser(6000);
        if (!fbUser) {
          localStorage.removeItem(LS_SESSION_KEY);
          window.location.replace('./index.html');
          return false;
        }

        const profileSnap = await withTimeout(
          getDoc(doc(db, COL_USERS, fbUser.uid)),
          8000,
          'verifikasi profil Firestore'
        );
        let freshUser = null;
        if (profileSnap.exists()) {
          freshUser = sanitizeUserRecord({
            ...profileSnap.data(),
            uid: fbUser.uid,
            id: fbUser.uid
          });
        } else {
          const tokenResult = await fbUser.getIdTokenResult();
          if (tokenResult?.claims?.admin === true) {
            freshUser = {
              uid: fbUser.uid,
              id: fbUser.uid,
              nama: sanitizePlainText(fbUser.displayName || 'Administrator SI-KARCIS', { maxLen: 100 }),
              unitTugas: 'Pengelola Sistem',
              email: sanitizeEmailInput(fbUser.email || ''),
              role: 'admin',
              status: 'approved'
            };
          }
        }

        if (!freshUser || freshUser.status !== 'approved' || (freshUser.role !== 'admin' && freshUser.role !== 'user')) {
          const diagReason = !freshUser
            ? `Dokumen karcis_users/${fbUser.uid} belum ditemukan pada Project ${firebaseConfig?.projectId || '-'}.`
            : `Profil karcis_users/${fbUser.uid} memiliki role="${String(freshUser.role || '')}" dan status="${String(
                freshUser.status || ''
              )}" (harus huruf kecil: role="admin"/"user" & status="approved").`;
          await signOut(auth).catch(() => {});
          localStorage.removeItem(LS_SESSION_KEY);
          showAuthGuardError(diagReason);
          return false;
        }

        state.mode = 'cloud';
        state.currentUser = freshUser;
        localStorage.setItem(LS_SESSION_KEY, JSON.stringify(toSessionSummary(freshUser)));

        onAuthStateChanged(auth, (activeUser) => {
          if (!activeUser) {
            detachAllListeners();
            localStorage.removeItem(LS_SESSION_KEY);
            window.location.replace('./index.html');
          }
        });

        hideAuthGuardScreen();
        applyRoleAccessUI();
        attachRealtimeListeners();

        if (freshUser.role === 'admin') {
          migrateLocalDataToCloudOnce().catch((migErr) => {
            safeDebugWarn('migrateLocalDataToCloudOnce', migErr);
          });
        }
        return true;
      } catch (cloudErr) {
        safeDebugWarn('initAuthAndBoot:cloud', cloudErr);
        showAuthGuardError(
          getSafeErrorMessage(
            cloudErr,
            'Koneksi ke server Firebase gagal atau melebihi batas waktu. Periksa jaringan lalu coba lagi.'
          )
        );
        return false;
      }
    }

    // Mode Fallback Lokal (hanya bila Firebase tidak dikonfigurasi pada .env)
    let session = null;
    try {
      session = JSON.parse(localStorage.getItem(LS_SESSION_KEY) || 'null');
    } catch {
      session = null;
    }

    if (!session || !session.uid) {
      localStorage.removeItem(LS_SESSION_KEY);
      window.location.replace('./index.html');
      return false;
    }

    ensureLocalDataSeeded();
    const users = readLocalArray(LS_USERS_KEY);
    const matched = users.find((u) => u.uid === session.uid || (u.id && u.id === session.uid)) || null;
    const freshUser = matched ? sanitizeUserRecord({ ...matched, uid: matched.uid || matched.id }) : null;

    if (!freshUser || freshUser.status !== 'approved' || (freshUser.role !== 'admin' && freshUser.role !== 'user')) {
      localStorage.removeItem(LS_SESSION_KEY);
      window.location.replace('./index.html');
      return false;
    }

    state.mode = 'local';
    state.currentUser = freshUser;
    hideAuthGuardScreen();
    applyRoleAccessUI();
    attachRealtimeListeners();
    return true;
  }

  await bootWithSession();
}

if (typeof window !== 'undefined') {
  window.addEventListener('load', () => {
    if (state.currentUser?.role === 'admin' && typeof window.Chart !== 'undefined') {
      updateCharts();
    }
  });
}

if (typeof document !== 'undefined') {
  initAuthAndBoot();
}
