import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export function buildWebBundle() {
  const webDir = join(dirname(__dirname), 'web');

  const template = readFileSync(join(webDir, 'index.template.html'), 'utf8');
  const css = readFileSync(join(webDir, 'styles.css'), 'utf8');
  const i18nJs = readFileSync(join(webDir, 'i18n.js'), 'utf8').replace(/<\/script>/gi, '<\\/script>');
  const appJs = readFileSync(join(webDir, 'app.js'), 'utf8').replace(/<\/script>/gi, '<\\/script>');

  const outHtml = template
    .replace('<!-- INLINE_STYLE -->', `<style>\n${css}\n  </style>`)
    .replace('<!-- INLINE_SCRIPTS -->', `<script>\n${i18nJs}\n  </script>\n  <script>\n${appJs}\n  </script>`);

  const outPath = join(webDir, 'index.html');
  writeFileSync(outPath, outHtml, 'utf8');
  const bytes = Buffer.byteLength(outHtml, 'utf8');
  console.log(`Built self-contained web/index.html (${bytes} bytes)`);
  return { outPath, bytes };
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === __filename) {
  buildWebBundle();
}
