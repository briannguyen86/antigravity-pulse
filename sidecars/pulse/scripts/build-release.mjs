#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVsixPackage, encodeZip } from './build-vsix.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pulseRoot = resolve(__dirname, '..');
const pluginRoot = resolve(pulseRoot, '..', '..');
const distDir = join(pluginRoot, 'dist');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.tmp', 'docs', 'tasks']);

function walkReleaseFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.tmp-')) continue;
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkReleaseFiles(full, out);
    } else if (entry.isFile()) {
      const st = statSync(full);
      if (st.isFile()) out.push(full);
    }
  }
  return out;
}

function sha256Hex(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function buildReleaseArtifacts() {
  const vsix = buildVsixPackage();
  const pluginManifest = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
  const version = String(pluginManifest.version || vsix.version || '1.0.0');

  const files = walkReleaseFiles(pluginRoot);
  const zipEntries = files.map((absPath) => ({
    name: `antigravity-pulse/${relative(pluginRoot, absPath).replace(/\\/g, '/')}`,
    data: readFileSync(absPath),
  }));

  mkdirSync(distDir, { recursive: true });
  const zipName = `antigravity-pulse-plugin-${version}.zip`;
  const zipPath = join(distDir, zipName);
  const zipBuf = encodeZip(zipEntries);
  writeFileSync(zipPath, zipBuf);

  const vsixName = vsix.outPath.split(/[/\\]/).pop();
  const sumsText = [
    `${sha256Hex(vsix.outPath)}  ${vsixName}`,
    `${sha256Hex(zipPath)}  ${zipName}`,
    '',
  ].join('\n');
  const sumsPath = join(distDir, 'SHA256SUMS.txt');
  writeFileSync(sumsPath, sumsText, 'utf8');

  return {
    vsixPath: vsix.outPath,
    vsixBytes: vsix.bytes,
    zipPath,
    zipBytes: zipBuf.length,
    zipFileCount: zipEntries.length,
    sumsPath,
  };
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === __filename) {
  const res = buildReleaseArtifacts();
  console.log(`Built VSIX: ${res.vsixPath} (${res.vsixBytes} bytes)`);
  console.log(`Built ZIP : ${res.zipPath} (${res.zipBytes} bytes, ${res.zipFileCount} files)`);
  console.log(`Checksums : ${res.sumsPath}`);
}
