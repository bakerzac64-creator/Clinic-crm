// Builds the static site: puts the shared header and footer into each page in
// src/ and writes the result to dist/. Run: node website/build.mjs
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// The product name lives here and nowhere else. The logo is parts/logo.svg
// (also copied to favicon.svg). The domain and email stay tendwise.com.au.
const BRAND = 'Tendwise';
const dist = join(here, 'dist');
mkdirSync(dist, { recursive: true });
const logo = readFileSync(join(here, 'parts/logo.svg'), 'utf8').trim();
const header = readFileSync(join(here, 'parts/header.html'), 'utf8').replace('LOGO', logo);
const footer = readFileSync(join(here, 'parts/footer.html'), 'utf8');

for (const f of readdirSync(join(here, 'src'))) {
  const html = readFileSync(join(here, 'src', f), 'utf8')
    .replace('<!-- header -->', header)
    .replace('<!-- footer -->', footer);
  // The 404 page is served at any path, so its links must be absolute.
  const named = html.replaceAll('{{BRAND}}', BRAND);
  const out = f === '404.html' ? named.replace(/(href|src)="(?!https?:|mailto:|\/|#)/g, '$1="/') : named;
  writeFileSync(join(dist, f), out);
}
for (const f of ['styles.css', 'robots.txt']) copyFileSync(join(here, f), join(dist, f));
writeFileSync(join(dist, 'form.js'), readFileSync(join(here, 'form.js'), 'utf8').replaceAll('{{BRAND}}', BRAND));
copyFileSync(join(here, 'parts/logo.svg'), join(dist, 'favicon.svg'));
console.log('Built', readdirSync(dist).length, 'files to', dist);
