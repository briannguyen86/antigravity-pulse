#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { buildWebBundle } from './build-web.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pulseRoot = resolve(__dirname, '..');
const pluginRoot = resolve(pulseRoot, '..', '..');
const extRoot = join(pluginRoot, 'vscode-extension');
const distDir = join(pluginRoot, 'dist');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** Generate crisp 128x128 RGBA PNG icon without external tools. */
function generatePulsePng(size = 128) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const wave = [
    [22, 66],
    [40, 66],
    [52, 34],
    [66, 94],
    [79, 52],
    [89, 66],
    [106, 66],
  ];

  for (let y = 0; y < size; y += 1) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0; // filter: None
    for (let x = 0; x < size; x += 1) {
      const pxOff = rowOff + 1 + x * 4;
      // Rounded-square SDF mask (margin 8, radius 26)
      const qx = Math.abs(x + 0.5 - size / 2) - (size / 2 - 8 - 26);
      const qy = Math.abs(y + 0.5 - size / 2) - (size / 2 - 8 - 26);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 26;
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
      if (bgAlpha <= 0) continue;

      const grad = (x + y) / (2 * size);
      let r = 2 + grad * 97;
      let g = 132 - grad * 30;
      let b = 199 + grad * 42;

      let minDist = 999;
      for (let i = 0; i < wave.length - 1; i += 1) {
        const d = distToSegment(x + 0.5, y + 0.5, wave[i][0], wave[i][1], wave[i + 1][0], wave[i + 1][1]);
        if (d < minDist) minDist = d;
      }
      const strokeMix = Math.max(0, Math.min(1, 4.6 - minDist));
      if (strokeMix > 0) {
        r = r * (1 - strokeMix) + 255 * strokeMix;
        g = g * (1 - strokeMix) + 255 * strokeMix;
        b = b * (1 - strokeMix) + 255 * strokeMix;
      }

      raw[pxOff] = Math.round(r);
      raw[pxOff + 1] = Math.round(g);
      raw[pxOff + 2] = Math.round(b);
      raw[pxOff + 3] = Math.round(bgAlpha * 255);
    }
  }

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function encodeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  // Fixed DOS timestamp (2026-12-03 13:30:00) for reproducible builds
  const dosTime = (13 << 11) | (30 << 5) | 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 3;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
    const rawCrc = crc32(rawBuf);
    const deflated = deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(rawCrc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(rawCrc, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    localParts.push(localHdr, nameBuf, compBuf);
    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildVsixPackage() {
  buildWebBundle();

  const iconPng = generatePulsePng(128);
  mkdirSync(join(extRoot, 'media'), { recursive: true });
  writeFileSync(join(extRoot, 'media', 'icon.png'), iconPng);

  const extPkg = JSON.parse(readFileSync(join(extRoot, 'package.json'), 'utf8'));
  const pluginManifest = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
  const version = String(extPkg.version || pluginManifest.version || '1.0.0');

  const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="mjs" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="html" ContentType="text/html" />
  <Default Extension="png" ContentType="image/png" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="txt" ContentType="text/plain" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`;

  const tags = Array.isArray(extPkg.keywords) && extPkg.keywords.length
    ? extPkg.keywords.join(',')
    : 'antigravity,tokens,analytics,cost,quota,optimizer';
  const categories = Array.isArray(extPkg.categories) && extPkg.categories.length
    ? extPkg.categories.join(',')
    : 'Other';

  const vsixManifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(extPkg.name)}" Version="${escapeXml(version)}" Publisher="${escapeXml(extPkg.publisher)}" />
    <DisplayName>${escapeXml(extPkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(extPkg.description)}</Description>
    <Tags>${escapeXml(tags)}</Tags>
    <Categories>${escapeXml(categories)}</Categories>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" d:Source="File" Path="extension/package.json" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" d:Source="File" Path="extension/README.md" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" d:Source="File" Path="extension/LICENSE.txt" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" d:Source="File" Path="extension/media/icon.png" />
  </Assets>
</PackageManifest>
`;

  const licensePath = existsSync(join(pluginRoot, 'LICENSE'))
    ? join(pluginRoot, 'LICENSE')
    : join(extRoot, 'LICENSE');

  const entries = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: 'extension.vsixmanifest', data: vsixManifestXml },
    { name: 'extension/package.json', data: readFileSync(join(extRoot, 'package.json')) },
    { name: 'extension/README.md', data: readFileSync(join(extRoot, 'README.md')) },
    ...(existsSync(licensePath) ? [{ name: 'extension/LICENSE.txt', data: readFileSync(licensePath) }] : []),
    { name: 'extension/extension.js', data: readFileSync(join(extRoot, 'extension.js')) },
    { name: 'extension/media/icon.png', data: iconPng },
    { name: 'extension/media/pulse-activity.svg', data: readFileSync(join(extRoot, 'media', 'pulse-activity.svg')) },
    { name: 'extension/pulse/package.json', data: readFileSync(join(pulseRoot, 'package.json')) },
    { name: 'extension/pulse/plugin.json', data: readFileSync(join(pluginRoot, 'plugin.json')) },
    { name: 'extension/pulse/pricing-catalog.json', data: readFileSync(join(pluginRoot, 'pricing-catalog.json')) },
    { name: 'extension/pulse/standalone.mjs', data: readFileSync(join(pulseRoot, 'standalone.mjs')) },
    { name: 'extension/pulse/web/index.html', data: readFileSync(join(pulseRoot, 'web', 'index.html')) },
  ];

  const backendDir = join(pulseRoot, 'backend');
  for (const name of readdirSync(backendDir).sort()) {
    if (!name.endsWith('.mjs')) continue;
    entries.push({
      name: `extension/pulse/backend/${name}`,
      data: readFileSync(join(backendDir, name)),
    });
  }

  mkdirSync(distDir, { recursive: true });
  const vsixFileName = `${extPkg.name}-${version}.vsix`;
  const outPath = join(distDir, vsixFileName);
  const zipBuf = encodeZip(entries);
  writeFileSync(outPath, zipBuf);

  return { outPath, bytes: zipBuf.length, fileCount: entries.length, version };
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && invoked === __filename && existsSync(extRoot)) {
  const res = buildVsixPackage();
  console.log(`Built VSIX: ${res.outPath} (${res.bytes} bytes, ${res.fileCount} files)`);
}
