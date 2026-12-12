#!/usr/bin/env node
// Zero-dependency cross-platform ZIP packer for Fern plugins.
// Always uses POSIX forward slashes so Windows builds pass fern-plugins registry CI.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const OUT_ZIP = path.join(DIST_DIR, "plugin.zip");

const FILES = [
  "manifest.json",
  "index.js",
  "sync_engine.js",
  "ticktick_api.js",
  "date_convert.js",
  "icons/ticktick.svg",
  "LICENSE",
  "README.md",
];

// Precompute CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS timestamp (2026-01-01 00:00:00) for deterministic builds
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const body = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    localParts.push(local, nameBuf, body);

    // Central directory header (46 bytes)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // signature
    central.writeUInt16LE(0x0314, 4); // version made by (Unix, 2.0)
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file 0644
    central.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
if (manifest.version !== pkg.version) {
  throw new Error(`Version mismatch: manifest.json=${manifest.version} vs package.json=${pkg.version}`);
}

const TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".json",
  ".md",
  ".svg",
  ".txt",
  ".css",
  ".yml",
  ".yaml",
]);

function isTextFile(relPath) {
  const base = path.posix.basename(relPath);
  if (base === "LICENSE") return true;
  return TEXT_EXTENSIONS.has(path.posix.extname(base).toLowerCase());
}

function readNormalizedBytes(fullPath, relPath) {
  const raw = fs.readFileSync(fullPath);
  if (!isTextFile(relPath)) return raw;
  // Normalize CRLF -> LF so Windows and Linux produce identical plugin.zip SHA-256 checksums.
  return Buffer.from(raw.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
}

const entries = FILES.map((rel) => {
  const full = path.join(REPO_ROOT, ...rel.split("/"));
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required archive file: ${rel}`);
  }
  return { name: rel, data: readNormalizedBytes(full, rel) };
});

fs.mkdirSync(DIST_DIR, { recursive: true });
const zipBytes = buildZip(entries);
fs.writeFileSync(OUT_ZIP, zipBytes);

const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
console.log(`Packed ${manifest.id} v${manifest.version} -> dist/plugin.zip (${zipBytes.length} bytes)`);
console.log(`SHA-256: ${sha256}`);
