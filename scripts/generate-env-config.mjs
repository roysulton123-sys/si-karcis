/**
 * Generator konfigurasi runtime klien (js/env.generated.js) dari Environment Variables / .env
 * Hanya menyalin variabel publik yang dibutuhkan Firebase Web SDK, TIDAK pernah mengekspor rahasia server.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parseDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) parsed[key] = val;
  }
  return parsed;
}

function isPlaceholder(val) {
  const s = String(val || '').trim();
  return !s || /^(your_|YOUR_|<|change_me)/i.test(s);
}

export function generateEnvConfig({ targetFile = path.join(rootDir, 'js', 'env.generated.js'), quiet = false } = {}) {
  const fileEnv = parseDotEnv(path.join(rootDir, '.env'));
  const readVar = (key) => {
    let val = String(process.env[key] ?? fileEnv[key] ?? '').trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }
    return val;
  };

  const apiKey = readVar('FIREBASE_API_KEY');
  const authDomain = readVar('FIREBASE_AUTH_DOMAIN');
  const projectId = readVar('FIREBASE_PROJECT_ID');
  const storageBucket = readVar('FIREBASE_STORAGE_BUCKET');
  const messagingSenderId = readVar('FIREBASE_MESSAGING_SENDER_ID');
  const appId = readVar('FIREBASE_APP_ID');

  const appEnvRaw = readVar('APP_ENV') || (process.env.CONTEXT === 'production' ? 'production' : 'development');
  const appEnv = appEnvRaw.toLowerCase() === 'production' ? 'production' : 'development';

  const adminEmails = readVar('ADMIN_EMAILS')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s.includes('@') && !isPlaceholder(s));

  const firebaseConfig = {
    apiKey: isPlaceholder(apiKey) ? '' : apiKey,
    authDomain: isPlaceholder(authDomain) ? '' : authDomain,
    projectId: isPlaceholder(projectId) ? '' : projectId,
    storageBucket: isPlaceholder(storageBucket) ? '' : storageBucket,
    messagingSenderId: isPlaceholder(messagingSenderId) ? '' : messagingSenderId,
    appId: isPlaceholder(appId) ? '' : appId
  };

  const payload = {
    appEnv,
    adminEmails,
    firebase: firebaseConfig
  };

  const output = `// AUTO-GENERATED FILE — JANGAN DI-COMMIT KE GITHUB (tercantum di .gitignore)
// Dibuat oleh scripts/generate-env-config.mjs dari .env / Netlify Environment Variables.
const ENV_CONFIG = ${JSON.stringify(payload, null, 2)};
if (typeof globalThis !== 'undefined') {
  globalThis.__SIKARCIS_ENV__ = ENV_CONFIG;
}
export default ENV_CONFIG;
export { ENV_CONFIG };
`;

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, output, 'utf8');
  if (!quiet) {
    const status = firebaseConfig.apiKey && firebaseConfig.projectId ? 'CLOUD' : 'LOCAL_FALLBACK';
    console.log(`[OK] Konfigurasi runtime dibuat (${appEnv} | ${status}) -> ${path.relative(rootDir, targetFile)}`);
  }
  return payload;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateEnvConfig();
}
