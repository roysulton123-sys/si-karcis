/**
 * Build Script Produksi Netlify (scripts/build-web.mjs)
 * Menghasilkan direktori dist/ yang HANYA berisi berkas web publik aman
 * (tidak menyalin .env, rules, script internal, ataupun folder Android).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateEnvConfig } from './generate-env-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

const isCiOrNetlify = process.env.NETLIFY === 'true' || process.env.CI === 'true';

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === 'env.generated.js') continue;
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// 1. Saat build lokal (bukan Netlify/CI), perbarui juga js/env.generated.js untuk live server lokal
if (!isCiOrNetlify) {
  generateEnvConfig({ targetFile: path.join(rootDir, 'js', 'env.generated.js'), quiet: true });
}

const rootPublicFiles = ['index.html', 'dashboard.html', 'manifest.webmanifest', 'sw.js'];
for (const file of rootPublicFiles) {
  const src = path.join(rootDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(distDir, file));
  }
}

const publicDirs = ['css', 'js', 'assets', 'apk'];
for (const dir of publicDirs) {
  const src = path.join(rootDir, dir);
  if (fs.existsSync(src)) {
    copyRecursive(src, path.join(distDir, dir));
  }
}

// Pastikan dist/js/env.generated.js selalu selaras dengan env proses build
generateEnvConfig({ targetFile: path.join(distDir, 'js', 'env.generated.js') });
console.log('[OK] Direktori dist/ siap untuk publikasi Netlify tanpa berkas sensitif.');
