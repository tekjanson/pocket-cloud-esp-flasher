"use strict";

const crypto = require("crypto");
const dns = require("dns");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

function isPrivateIp(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return true;
  if (s === "::1" || s === "::" || s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd")) return true;
  const v4 = s.startsWith("::ffff:") ? s.slice(7) : s;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split(".").map((n) => parseInt(n, 10));
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

async function assertSafeDownloadUrl(parsedUrl, { allowPrivateUrls = false } = {}) {
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw Object.assign(new Error("Only http:// and https:// URLs are supported"), { statusCode: 400 });
  }
  if (allowPrivateUrls) return;
  const host = String(parsedUrl.hostname || "").trim().toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "metadata.google.internal") {
    throw Object.assign(new Error(`Blocked internal/private URL host: ${host}`), { statusCode: 403 });
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error(`Blocked private/loopback IP URL: ${host}`), { statusCode: 403 });
    }
    return;
  }
  try {
    const records = await dns.promises.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIp(r.address))) {
      throw Object.assign(new Error(`Blocked private DNS resolution for host: ${host}`), { statusCode: 403 });
    }
  } catch (err) {
    if (err && err.statusCode) throw err;
    throw Object.assign(new Error(`DNS lookup failed for ${host}: ${err.message}`), { statusCode: 400 });
  }
}

const MAX_BIN_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY = 100;

const BUILTIN_PRESETS = [
  {
    id: "wled-esp32",
    name: "WLED 0.14.4 (ESP32)",
    chip: "ESP32",
    offset: "0x10000",
    note: "App image at 0x10000 (for boards already having bootloader) or use WLED web installer manifest",
    url: "https://github.com/Aircoookie/WLED/releases/download/v0.14.4/WLED_0.14.4_ESP32.bin",
  },
  {
    id: "wled-esp8266",
    name: "WLED 0.14.4 (ESP8266)",
    chip: "ESP8266",
    offset: "0x0",
    note: "Full flash binary at 0x0 for D1 Mini / NodeMCU",
    url: "https://github.com/Aircoookie/WLED/releases/download/v0.14.4/WLED_0.14.4_ESP8266.bin",
  },
  {
    id: "tasmota-esp32",
    name: "Tasmota32 Factory (ESP32)",
    chip: "ESP32",
    offset: "0x0",
    note: "Factory merged image at 0x0",
    url: "https://ota.tasmota.com/tasmota32/release/tasmota32.factory.bin",
  },
  {
    id: "tasmota-esp8266",
    name: "Tasmota (ESP8266)",
    chip: "ESP8266",
    offset: "0x0",
    note: "Standard Tasmota binary at 0x0",
    url: "https://ota.tasmota.com/tasmota/release/tasmota.bin",
  },
  {
    id: "micropython-esp32",
    name: "MicroPython v1.24.1 (ESP32)",
    chip: "ESP32",
    offset: "0x1000",
    note: "Standard ESP32 generic firmware at 0x1000",
    url: "https://micropython.org/resources/firmware/ESP32_GENERIC-20241129-v1.24.1.bin",
  },
  {
    id: "micropython-esp32-c3",
    name: "MicroPython v1.24.1 (ESP32-C3)",
    chip: "ESP32-C3",
    offset: "0x0",
    note: "ESP32-C3 generic firmware at 0x0",
    url: "https://micropython.org/resources/firmware/ESP32_GENERIC_C3-20241129-v1.24.1.bin",
  },
  {
    id: "micropython-esp32-s3",
    name: "MicroPython v1.24.1 (ESP32-S3)",
    chip: "ESP32-S3",
    offset: "0x0",
    note: "ESP32-S3 generic firmware at 0x0",
    url: "https://micropython.org/resources/firmware/ESP32_GENERIC_S3-20241129-v1.24.1.bin",
  },
];

function sanitizeFilename(name, fallback = "firmware.bin") {
  const base = path.basename(String(name || fallback)).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base || fallback;
}

function normalizeOffsetHex(val, fallback = "0x0") {
  const raw = String(val === undefined || val === null || val === "" ? fallback : val).trim().toLowerCase();
  const num = raw.startsWith("0x") ? parseInt(raw, 16) : parseInt(raw, 10);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return "0x" + num.toString(16);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function createFirmwareStore({ dataDir = null, fetchFn = null, allowPrivateUrls = false } = {}) {
  const rootDir = path.resolve(dataDir || path.join(os.homedir(), ".cluster", "esp-flasher"));
  const fwDir = path.join(rootDir, "firmware");
  const indexFile = path.join(fwDir, "index.json");
  const historyFile = path.join(rootDir, "history.json");
  const doFetch = fetchFn || globalThis.fetch;

  fs.mkdirSync(fwDir, { recursive: true });

  function loadIndex() {
    const items = readJsonSafe(indexFile, []);
    return Array.isArray(items) ? items : [];
  }

  function saveIndex(items) {
    writeJsonAtomic(indexFile, items);
  }

  function listFirmware() {
    return loadIndex();
  }

  function getFirmware(id) {
    return loadIndex().find((f) => f.id === id) || null;
  }

  function saveFirmware({
    name,
    filename,
    buffer,
    chipHint = "",
    defaultOffset = "0x0",
    notes = "",
    source = "upload",
    parts = null,
  }) {
    const id = `fw_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const itemDir = path.join(fwDir, id);
    fs.mkdirSync(itemDir, { recursive: true });

    let savedParts = [];
    if (Array.isArray(parts) && parts.length > 0) {
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        const buf = Buffer.isBuffer(p.buffer) ? p.buffer : Buffer.from(p.buffer || "");
        if (!buf.length) throw Object.assign(new Error(`Part ${i} is empty`), { statusCode: 400 });
        if (buf.length > MAX_BIN_BYTES) {
          throw Object.assign(new Error(`Part ${i} exceeds 16 MB firmware limit`), { statusCode: 413 });
        }
        const safeFile = sanitizeFilename(p.filename || `part-${i}.bin`);
        const absPath = path.resolve(itemDir, safeFile);
        if (!absPath.startsWith(itemDir + path.sep)) {
          throw Object.assign(new Error("Invalid filename"), { statusCode: 400 });
        }
        fs.writeFileSync(absPath, buf);
        savedParts.push({
          index: i,
          filename: safeFile,
          offset: normalizeOffsetHex(p.offset, "0x0"),
          size: buf.length,
          sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        });
      }
    } else {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
      if (!buf.length) throw Object.assign(new Error("Empty firmware binary"), { statusCode: 400 });
      if (buf.length > MAX_BIN_BYTES) {
        throw Object.assign(new Error("Firmware exceeds 16 MB limit"), { statusCode: 413 });
      }
      const safeFile = sanitizeFilename(filename || "firmware.bin");
      const absPath = path.resolve(itemDir, safeFile);
      if (!absPath.startsWith(itemDir + path.sep)) {
        throw Object.assign(new Error("Invalid filename"), { statusCode: 400 });
      }
      fs.writeFileSync(absPath, buf);
      savedParts.push({
        index: 0,
        filename: safeFile,
        offset: normalizeOffsetHex(defaultOffset, "0x0"),
        size: buf.length,
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      });
    }

    const totalSize = savedParts.reduce((sum, p) => sum + p.size, 0);
    const entry = {
      id,
      name: String(name || savedParts[0].filename).trim(),
      filename: savedParts[0].filename,
      chipHint: String(chipHint || "").trim(),
      defaultOffset: savedParts[0].offset,
      notes: String(notes || "").trim(),
      source: String(source || "upload"),
      size: totalSize,
      sha256: savedParts[0].sha256,
      parts: savedParts,
      createdAt: new Date().toISOString(),
    };

    const list = [entry, ...loadIndex()];
    saveIndex(list);
    return entry;
  }

  function getFirmwarePartPath(id, partIndex = 0) {
    const entry = getFirmware(id);
    if (!entry) return null;
    const parts = Array.isArray(entry.parts) && entry.parts.length ? entry.parts : [{ filename: entry.filename, offset: entry.defaultOffset }];
    const part = parts[Number(partIndex) || 0];
    if (!part) return null;
    const itemDir = path.resolve(fwDir, entry.id);
    const absPath = path.resolve(itemDir, part.filename);
    if (!absPath.startsWith(itemDir + path.sep) || !fs.existsSync(absPath)) return null;
    return { entry, part, absPath };
  }

  function getFirmwareBuffer(id, partIndex = 0) {
    const info = getFirmwarePartPath(id, partIndex);
    if (!info) return null;
    return {
      entry: info.entry,
      part: info.part,
      buffer: fs.readFileSync(info.absPath),
    };
  }

  function deleteFirmware(id) {
    const list = loadIndex();
    const target = list.find((f) => f.id === id);
    if (!target) return false;
    saveIndex(list.filter((f) => f.id !== id));
    const itemDir = path.resolve(fwDir, id);
    if (itemDir.startsWith(fwDir + path.sep)) {
      fs.rmSync(itemDir, { recursive: true, force: true });
    }
    return true;
  }

  async function downloadBinary(url) {
    const parsed = new URL(url);
    await assertSafeDownloadUrl(parsed, { allowPrivateUrls: allowPrivateUrls || Boolean(fetchFn) });
    const res = await doFetch(parsed.toString(), { signal: AbortSignal.timeout(45000) });
    if (!res.ok) {
      throw Object.assign(new Error(`HTTP ${res.status} fetching ${url}`), { statusCode: 502 });
    }
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > MAX_BIN_BYTES) {
      throw Object.assign(new Error(`Downloaded file exceeds 16 MB limit (${url})`), { statusCode: 413 });
    }
    return buf;
  }

  async function fetchFromUrl(rawUrl, { name = "", chipHint = "", defaultOffset = "0x0" } = {}) {
    let parsed;
    try {
      parsed = new URL(String(rawUrl || "").trim());
    } catch {
      throw Object.assign(new Error("Invalid firmware URL"), { statusCode: 400 });
    }
    await assertSafeDownloadUrl(parsed, { allowPrivateUrls: allowPrivateUrls || Boolean(fetchFn) });

    const res = await doFetch(parsed.toString(), { signal: AbortSignal.timeout(45000) });
    if (!res.ok) {
      throw Object.assign(new Error(`HTTP ${res.status} fetching ${parsed.toString()}`), { statusCode: 502 });
    }
    const contentType = String(res.headers && res.headers.get ? res.headers.get("content-type") || "" : "").toLowerCase();
    const pathnameLower = parsed.pathname.toLowerCase();

    if (pathnameLower.endsWith(".json") || contentType.includes("application/json")) {
      const manifest = await res.json();
      const builds = Array.isArray(manifest.builds) ? manifest.builds : [];
      if (!builds.length || !Array.isArray(builds[0].parts) || !builds[0].parts.length) {
        throw Object.assign(new Error("ESP Web Tools manifest has no builds[0].parts"), { statusCode: 400 });
      }
      const build = builds[0];
      const parts = [];
      for (const p of build.parts) {
        const partUrl = new URL(String(p.path), parsed).toString();
        const buf = await downloadBinary(partUrl);
        const partFilename = path.basename(new URL(partUrl).pathname) || "part.bin";
        parts.push({
          filename: partFilename,
          offset: normalizeOffsetHex(p.offset !== undefined ? p.offset : 0, "0x0"),
          buffer: buf,
        });
      }
      return saveFirmware({
        name: name || manifest.name || path.basename(parsed.pathname, ".json"),
        chipHint: chipHint || build.chipFamily || "",
        notes: `Imported from manifest: ${parsed.toString()}`,
        source: parsed.toString(),
        parts,
      });
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BIN_BYTES) {
      throw Object.assign(new Error("Downloaded binary exceeds 16 MB limit"), { statusCode: 413 });
    }
    const fname = sanitizeFilename(path.basename(parsed.pathname) || "firmware.bin");
    return saveFirmware({
      name: name || fname,
      filename: fname,
      buffer: buf,
      chipHint,
      defaultOffset,
      notes: `Fetched from ${parsed.toString()}`,
      source: parsed.toString(),
    });
  }

  function listHistory() {
    const items = readJsonSafe(historyFile, []);
    return Array.isArray(items) ? items : [];
  }

  function recordHistory(entry) {
    const item = {
      id: entry.id || `hist_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      mode: entry.mode || "cluster",
      nodeId: entry.nodeId || null,
      port: entry.port || null,
      chip: entry.chip || "",
      firmwareName: entry.firmwareName || "firmware.bin",
      firmwareId: entry.firmwareId || null,
      offset: entry.offset || "0x0",
      baud: entry.baud || 460800,
      ok: entry.ok !== false,
      error: entry.error || null,
      durationMs: entry.durationMs || null,
      timestamp: entry.timestamp || new Date().toISOString(),
    };
    const list = [item, ...listHistory()].slice(0, MAX_HISTORY);
    writeJsonAtomic(historyFile, list);
    return item;
  }

  return {
    rootDir,
    getPresets: () => BUILTIN_PRESETS,
    listFirmware,
    getFirmware,
    saveFirmware,
    getFirmwarePartPath,
    getFirmwareBuffer,
    deleteFirmware,
    fetchFromUrl,
    listHistory,
    recordHistory,
  };
}

module.exports = {
  createFirmwareStore,
  MAX_BIN_BYTES,
  normalizeOffsetHex,
  sanitizeFilename,
};
