"use strict";

const crypto = require("crypto");

function isBlockedOtaHost(hostname, { allowLoopback = false } = {}) {
  const h = String(hostname || "").trim().toLowerCase();
  if (!h) return true;
  if (h === "169.254.169.254" || h.startsWith("169.254.") || h.startsWith("fe80:") || h === "metadata.google.internal") {
    return true;
  }
  if (!allowLoopback && (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "::1" || h === "::" || h.startsWith("127."))) {
    return true;
  }
  return false;
}

function resolveOtaEndpoint({ host, protocol = "wled", pathOverride = "", allowLoopback = false }) {
  const raw = String(host || "").trim();
  if (!raw) throw Object.assign(new Error("Missing target host/IP"), { statusCode: 400 });

  let baseUrl;
  if (/^https?:\/\//i.test(raw)) {
    baseUrl = new URL(raw);
  } else {
    baseUrl = new URL(`http://${raw}`);
  }
  if (isBlockedOtaHost(baseUrl.hostname, { allowLoopback })) {
    throw Object.assign(new Error(`Refusing blocked host: ${baseUrl.hostname}`), { statusCode: 403 });
  }

  const proto = String(protocol || "wled").toLowerCase();
  let endpointPath = String(pathOverride || "").trim();
  let fieldName = "update";

  if (proto === "wled") {
    endpointPath = endpointPath || "/update";
    fieldName = "update";
  } else if (proto === "tasmota") {
    endpointPath = endpointPath || "/u2";
    fieldName = "u2";
  } else if (proto === "esphome") {
    endpointPath = endpointPath || "/update";
    fieldName = "update";
  } else {
    endpointPath = endpointPath || "/update";
    fieldName = "firmware";
  }

  if (!endpointPath.startsWith("/")) endpointPath = "/" + endpointPath;
  const targetUrl = new URL(endpointPath, baseUrl.origin).toString();
  return { targetUrl, fieldName, protocol: proto, host: baseUrl.host };
}

function buildMultipartBody({ fieldName, filename, buffer }) {
  const boundary = `----PocketCloudEspOta${crypto.randomBytes(8).toString("hex")}`;
  const cleanName = String(filename || "firmware.bin").replace(/["\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${cleanName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    body: Buffer.concat([head, buffer, tail]),
  };
}

async function flashHttpOta({
  host,
  protocol = "wled",
  pathOverride = "",
  username = "",
  password = "",
  filename = "firmware.bin",
  buffer,
  rawBinary = false,
  fetchFn = null,
}) {
  const doFetch = fetchFn || globalThis.fetch;
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw Object.assign(new Error("Missing firmware binary buffer"), { statusCode: 400 });
  }

  const { targetUrl, fieldName, protocol: proto, host: resolvedHost } = resolveOtaEndpoint({
    host,
    protocol,
    pathOverride,
    allowLoopback: Boolean(fetchFn),
  });

  const headers = {};
  if (username || password) {
    const token = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    headers.Authorization = `Basic ${token}`;
  }

  let body;
  if (rawBinary) {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Length"] = String(buffer.length);
    body = buffer;
  } else {
    const mp = buildMultipartBody({ fieldName, filename, buffer });
    headers["Content-Type"] = `multipart/form-data; boundary=${mp.boundary}`;
    headers["Content-Length"] = String(mp.body.length);
    body = mp.body;
  }

  const startedAt = Date.now();
  const res = await doFetch(targetUrl, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text().catch(() => "");
  const durationMs = Date.now() - startedAt;

  if (!res.ok) {
    throw Object.assign(
      new Error(`OTA target ${resolvedHost} returned HTTP ${res.status}: ${text.slice(0, 200)}`),
      { statusCode: 502 }
    );
  }

  return {
    ok: true,
    host: resolvedHost,
    targetUrl,
    protocol: proto,
    status: res.status,
    bytes: buffer.length,
    durationMs,
    responseSnippet: text.slice(0, 300),
  };
}

module.exports = {
  flashHttpOta,
  resolveOtaEndpoint,
  buildMultipartBody,
};
