"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { createFirmwareStore, MAX_BIN_BYTES } = require("./lib/firmware-store");
const { createClusterUsbManager } = require("./lib/cluster-usb");
const { flashHttpOta } = require("./lib/ota-flasher");
const { ensureSelfSignedCert } = require("./lib/tls-cert");

const eventBus = loadShared("event-bus");
const appKit = loadShared("app-kit");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const normalizeBasePath = appKit.normalizeBasePath;
const stripBasePath = appKit.stripBasePath;

function resolveLanIp() {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries || []) {
      if (addr && addr.family === "IPv4" && !addr.internal && !addr.address.startsWith("100.")) {
        return addr.address;
      }
    }
  }
  return "127.0.0.1";
}

const sendJson = (res, statusCode, payload) => appKit.sendJson(res, statusCode, payload);

function readRawBody(req, maxBytes = MAX_BIN_BYTES + 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Upload body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes = 24 * 1024 * 1024) {
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }
}

function createEspFlasherApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "3800", 10) || 3800;
  const disableHttps = Boolean(opts.httpsPort === 0 || process.env.DISABLE_HTTPS === "1");
  const httpsPort = disableHttps
    ? 0
    : opts.httpsPort !== undefined
      ? opts.httpsPort
      : parseInt(process.env.HTTPS_PORT || "3843", 10) || 3843;
  const basePath = normalizeBasePath(opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/esp-flasher");
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const lanIp = opts.streamHost || resolveLanIp();
  let activeHttpsPort = null;
  let activeTlsSource = null;

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "esp-flasher",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://${lanIp}:${port}${basePath}/`,
        capabilities: ["esp-cluster-usb-flash", "esp-web-serial", "esp-wifi-ota", "serial-monitor"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const firmwareStore =
    opts.firmwareStore ||
    createFirmwareStore({
      dataDir: opts.dataDir || null,
      fetchFn: opts.fetchFn || null,
    });

  const usbManager =
    opts.usbManager ||
    createClusterUsbManager({
      nodeId,
      peersPath: opts.peersPath || null,
      initialPeers: opts.initialPeers || null,
      clusterToken: opts.clusterToken || "",
      firmwareStore,
      bus,
      fetchFn: opts.fetchFn || null,
      execLocalFn: opts.execLocalFn || null,
      spawnLocalFn: opts.spawnLocalFn || null,
    });

  const sseClients = new Set();
  function broadcastSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function getHttpsOrigin() {
    return activeHttpsPort ? `https://${lanIp}:${activeHttpsPort}${basePath}` : null;
  }

  function getClusterHttpsOrigin() {
    return `https://pocket-cloud.local:8443${basePath}`;
  }

  function buildOverviewPayload() {
    const mq = bus && bus.getSnapshot ? bus.getSnapshot() : { connected: false };
    const scan = usbManager.getScanSnapshot();
    return {
      ok: true,
      app: "esp-flasher",
      version: PKG_VERSION,
      nodeId,
      httpsOrigin: getHttpsOrigin(),
      clusterHttpsOrigin: getClusterHttpsOrigin(),
      tlsSource: activeTlsSource,
      mqtt: {
        connected: Boolean(mq.connected),
        host: mq.activeHost || null,
        port: mq.port || 1883,
      },
      scan,
      firmware: firmwareStore.listFirmware(),
      presets: firmwareStore.getPresets(),
      jobs: usbManager.listJobs(),
      serialSessions: usbManager.listSerialSessions(),
      history: firmwareStore.listHistory(),
    };
  }

  let overviewTimer = null;
  function scheduleOverviewBroadcast() {
    if (overviewTimer) return;
    overviewTimer = setTimeout(() => {
      overviewTimer = null;
      broadcastSse("overview", buildOverviewPayload());
    }, 80);
  }

  usbManager.on("change", scheduleOverviewBroadcast);
  usbManager.on("scan", (scan) => broadcastSse("scan", scan));
  usbManager.on("job", (job) => broadcastSse("job", job));
  usbManager.on("serial-data", (d) => broadcastSse("serial-data", d));
  usbManager.on("serial-status", (s) => broadcastSse("serial-status", s));

  function serveStatic(relPath, res, req) {
    if (String(relPath || "").startsWith("/shared-ui/")) {
      return appKit.serveSharedUiAsset(__dirname, relPath.slice("/shared-ui/".length), res, req);
    }
    return appKit.serveStaticFile(PUBLIC_DIR, relPath === "/" || !relPath ? "index.html" : relPath, res, {
      req,
      cacheControl: "no-cache",
    });
  }

  async function handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const mq = bus && bus.getSnapshot ? bus.getSnapshot() : { connected: false };
        const scan = usbManager.getScanSnapshot();
        const jobs = usbManager.listJobs();
        return sendJson(res, 200, {
          ok: true,
          app: "esp-flasher",
          version: PKG_VERSION,
          nodeId,
          httpsOrigin: getHttpsOrigin(),
          clusterHttpsOrigin: getClusterHttpsOrigin(),
          tlsSource: activeTlsSource,
          mqttConnected: Boolean(mq.connected),
          mqttHost: mq.activeHost || null,
          devicesCount: (scan.devices || []).length,
          firmwareCount: firmwareStore.listFirmware().length,
          activeJobsCount: jobs.filter((j) => j.status === "running").length,
        });
      }

      if (p === "/api/overview" && req.method === "GET") {
        return sendJson(res, 200, buildOverviewPayload());
      }

      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(`event: overview\ndata: ${JSON.stringify(buildOverviewPayload())}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (p === "/api/devices" && req.method === "GET") {
        const snap = usbManager.getScanSnapshot();
        if (!snap.scannedAt) {
          return sendJson(res, 200, await usbManager.scanFleet());
        }
        return sendJson(res, 200, snap);
      }

      if (p === "/api/devices/scan" && req.method === "POST") {
        const snap = await usbManager.scanFleet({ force: true });
        return sendJson(res, 200, snap);
      }

      const installMatch = p.match(/^\/api\/nodes\/([^/]+)\/install-esptool$/);
      if (installMatch && req.method === "POST") {
        const job = await usbManager.installEsptoolOnNode(decodeURIComponent(installMatch[1]));
        return sendJson(res, 202, { ok: true, job });
      }

      if (p === "/api/devices/probe" && req.method === "POST") {
        const body = await readJsonBody(req);
        const info = await usbManager.probeDevice({
          nodeId: body.nodeId,
          port: body.port,
          baud: body.baud || 115200,
          allowProtected: Boolean(body.allowProtected),
        });
        return sendJson(res, 200, info);
      }

      if (p === "/api/devices/reset" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await usbManager.resetDevice({
          nodeId: body.nodeId,
          port: body.port,
          allowProtected: Boolean(body.allowProtected),
        });
        return sendJson(res, 200, out);
      }

      if (p === "/api/flash" && req.method === "POST") {
        const body = await readJsonBody(req);
        const job = await usbManager.startFlashJob({
          nodeId: body.nodeId,
          port: body.port,
          firmwareId: body.firmwareId || null,
          inlineBase64: body.base64 || null,
          inlineFilename: body.filename || "firmware.bin",
          offset: body.offset || null,
          parts: body.parts || null,
          baud: body.baud || 460800,
          eraseAll: Boolean(body.eraseAll),
          flashMode: body.flashMode || "keep",
          flashFreq: body.flashFreq || "keep",
          flashSize: body.flashSize || "detect",
          allowProtected: Boolean(body.allowProtected),
        });
        return sendJson(res, 202, { ok: true, job });
      }

      if (p === "/api/erase" && req.method === "POST") {
        const body = await readJsonBody(req);
        const job = await usbManager.startEraseJob({
          nodeId: body.nodeId,
          port: body.port,
          baud: body.baud || 460800,
          allowProtected: Boolean(body.allowProtected),
        });
        return sendJson(res, 202, { ok: true, job });
      }

      if (p === "/api/jobs" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, jobs: usbManager.listJobs() });
      }

      const jobMatch = p.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        if (req.method === "GET") {
          const job = usbManager.getJob(jobId);
          if (!job) return sendJson(res, 404, { error: "Job not found" });
          return sendJson(res, 200, job);
        }
        if (req.method === "DELETE") {
          const job = await usbManager.cancelJob(jobId);
          return sendJson(res, 200, { ok: true, job });
        }
      }

      if (p === "/api/firmware" && req.method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          firmware: firmwareStore.listFirmware(),
          presets: firmwareStore.getPresets(),
        });
      }

      if (p === "/api/firmware/upload" && req.method === "POST") {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        let entry;
        if (ct.includes("application/json")) {
          const body = await readJsonBody(req);
          const buf = Buffer.from(String(body.base64 || ""), "base64");
          entry = firmwareStore.saveFirmware({
            name: body.name || body.filename || "firmware.bin",
            filename: body.filename || "firmware.bin",
            buffer: buf,
            chipHint: body.chipHint || "",
            defaultOffset: body.offset || body.defaultOffset || "0x0",
            notes: body.notes || "",
            source: "upload",
          });
        } else {
          const buf = await readRawBody(req);
          const filename = req.headers["x-filename"] || urlObj.searchParams.get("filename") || "firmware.bin";
          const name = req.headers["x-name"] || urlObj.searchParams.get("name") || filename;
          const chipHint = req.headers["x-chip-hint"] || urlObj.searchParams.get("chipHint") || "";
          const defaultOffset = req.headers["x-offset"] || urlObj.searchParams.get("offset") || "0x0";
          entry = firmwareStore.saveFirmware({
            name,
            filename,
            buffer: buf,
            chipHint,
            defaultOffset,
            source: "upload",
          });
        }
        scheduleOverviewBroadcast();
        return sendJson(res, 201, { ok: true, firmware: entry });
      }

      if (p === "/api/firmware/fetch-url" && req.method === "POST") {
        const body = await readJsonBody(req);
        const entry = await firmwareStore.fetchFromUrl(body.url, {
          name: body.name || "",
          chipHint: body.chipHint || "",
          defaultOffset: body.offset || body.defaultOffset || "0x0",
        });
        scheduleOverviewBroadcast();
        return sendJson(res, 201, { ok: true, firmware: entry });
      }

      const fwDlMatch = p.match(/^\/api\/firmware\/([^/]+)\/download$/);
      if (fwDlMatch && req.method === "GET") {
        const id = decodeURIComponent(fwDlMatch[1]);
        const partIdx = parseInt(urlObj.searchParams.get("part") || "0", 10) || 0;
        const info = firmwareStore.getFirmwarePartPath(id, partIdx);
        if (!info) return sendJson(res, 404, { error: "Firmware not found" });
        const st = fs.statSync(info.absPath);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": st.size,
          "Content-Disposition": `attachment; filename="${info.part.filename}"`,
          "Cache-Control": "no-store",
        });
        fs.createReadStream(info.absPath).pipe(res);
        return;
      }

      const fwDelMatch = p.match(/^\/api\/firmware\/([^/]+)$/);
      if (fwDelMatch && req.method === "DELETE") {
        const deleted = firmwareStore.deleteFirmware(decodeURIComponent(fwDelMatch[1]));
        if (!deleted) return sendJson(res, 404, { error: "Firmware not found" });
        scheduleOverviewBroadcast();
        return sendJson(res, 200, { ok: true });
      }

      if (p === "/api/ota/flash" && req.method === "POST") {
        const body = await readJsonBody(req);
        let buffer;
        let filename = body.filename || "firmware.bin";
        let fwName = filename;
        if (body.firmwareId) {
          const info = firmwareStore.getFirmwareBuffer(body.firmwareId, body.partIndex || 0);
          if (!info) return sendJson(res, 404, { error: "Firmware not found" });
          buffer = info.buffer;
          filename = info.part.filename;
          fwName = info.entry.name;
        } else if (body.base64) {
          buffer = Buffer.from(String(body.base64), "base64");
        } else {
          return sendJson(res, 400, { error: "Provide firmwareId or base64 binary" });
        }

        const result = await flashHttpOta({
          host: body.host,
          protocol: body.protocol || "wled",
          pathOverride: body.path || "",
          username: body.username || "",
          password: body.password || "",
          filename,
          buffer,
          rawBinary: Boolean(body.rawBinary),
          fetchFn: opts.fetchFn || null,
        });

        const hist = firmwareStore.recordHistory({
          mode: "wifi-ota",
          nodeId: result.host,
          port: result.protocol,
          chip: body.protocol || "OTA",
          firmwareName: fwName,
          firmwareId: body.firmwareId || null,
          offset: "OTA",
          ok: true,
          durationMs: result.durationMs,
        });
        scheduleOverviewBroadcast();
        return sendJson(res, 200, { ...result, history: hist });
      }

      if (p === "/api/serial/sessions" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, sessions: usbManager.listSerialSessions() });
      }

      if (p === "/api/serial/start" && req.method === "POST") {
        const body = await readJsonBody(req);
        const session = await usbManager.startSerialMonitor({
          nodeId: body.nodeId,
          port: body.port,
          baud: body.baud || 115200,
          allowProtected: Boolean(body.allowProtected),
        });
        return sendJson(res, 201, { ok: true, session });
      }

      if (p === "/api/serial/send" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = await usbManager.sendSerialInput(body.sessionId, body.data || "");
        return sendJson(res, 200, out);
      }

      if (p === "/api/serial/stop" && req.method === "POST") {
        const body = await readJsonBody(req);
        const session = await usbManager.stopSerialMonitor(body.sessionId);
        return sendJson(res, 200, { ok: true, session });
      }

      if (p === "/api/history" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, history: firmwareStore.listHistory() });
      }

      if (p === "/api/history" && req.method === "POST") {
        const body = await readJsonBody(req);
        const item = firmwareStore.recordHistory(body);
        scheduleOverviewBroadcast();
        return sendJson(res, 201, { ok: true, item });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return serveStatic(p, res, req);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const statusCode = err && err.statusCode ? err.statusCode : 500;
      return sendJson(res, statusCode, { error: err && err.message ? err.message : String(err) });
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res);
  });

  let httpsServer = null;
  if (httpsPort > 0) {
    const tlsCert = ensureSelfSignedCert({
      certDir: path.join(firmwareStore.rootDir, "tls"),
      lanIp,
      clusterTlsDir: opts.clusterTlsDir || null,
    });
    if (tlsCert) {
      activeTlsSource = tlsCert.source;
      httpsServer = https.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (req, res) => {
        handleRequest(req, res);
      });
    }
  }

  let initialScanTimer = null;

  async function start() {
    if (bus && typeof bus.start === "function") {
      bus.start();
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    if (httpsServer) {
      try {
        await new Promise((resolve, reject) => {
          httpsServer.once("error", reject);
          httpsServer.listen(httpsPort, "0.0.0.0", () => {
            httpsServer.removeListener("error", reject);
            activeHttpsPort = httpsServer.address().port;
            resolve();
          });
        });
      } catch (err) {
        console.warn(`[esp-flasher] HTTPS port ${httpsPort} unavailable: ${err.message}`);
        httpsServer = null;
        activeHttpsPort = null;
      }
    }

    if (opts.autoScan !== false) {
      initialScanTimer = setTimeout(() => {
        usbManager.scanFleet().catch(() => {});
      }, 250);
    }

    return {
      port: server.address().port,
      httpsPort: activeHttpsPort,
    };
  }

  async function stop() {
    if (initialScanTimer) clearTimeout(initialScanTimer);
    if (overviewTimer) clearTimeout(overviewTimer);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    await usbManager.stopAll();
    if (bus && typeof bus.stop === "function") {
      try { await bus.stop(); } catch {}
    }
    if (httpsServer) {
      await new Promise((resolve) => httpsServer.close(() => resolve()));
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    httpsServer,
    start,
    stop,
    port,
    basePath,
    firmwareStore,
    usbManager,
  };
}

if (require.main === module) {
  const app = createEspFlasherApp();
  app.start().then((info) => {
    console.log(`[esp-flasher] v${PKG_VERSION} listening on http://0.0.0.0:${info.port}${app.basePath}/`);
    if (info.httpsPort) {
      console.log(`[esp-flasher] HTTPS listening on https://0.0.0.0:${info.httpsPort}${app.basePath}/`);
    }
  });
  const shutdown = () => {
    app.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = {
  createEspFlasherApp,
};
