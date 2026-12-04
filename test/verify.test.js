"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { classifyUsbDevice } = require("../lib/device-classifier");
const { createFirmwareStore } = require("../lib/firmware-store");
const { createEspFlasherApp } = require("../server");

describe("esp-flasher", () => {
  it("classifies ESP bridges and protects Zigbee & phone modems", () => {
    const espC3 = classifyUsbDevice({
      port: "/dev/ttyACM1",
      vendorId: "303a",
      productId: "1001",
      product: "USB JTAG/serial debug unit",
    });
    assert.equal(espC3.espLikelihood, "high");
    assert.equal(espC3.protected, false);
    assert.equal(espC3.flashable, true);

    const zigbee = classifyUsbDevice({
      port: "/dev/ttyUSB0",
      vendorId: "10c4",
      productId: "ea60",
      byId: ["usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_1234-if00-port0"],
    });
    assert.equal(zigbee.protected, true);
    assert.equal(zigbee.espLikelihood, "protected");
    assert.equal(zigbee.flashable, false);

    const samsung = classifyUsbDevice({
      port: "/dev/ttyACM0",
      vendorId: "04e8",
      productId: "6860",
      manufacturer: "SAMSUNG",
      product: "SAMSUNG_Android",
    });
    assert.equal(samsung.protected, true);
    assert.equal(samsung.flashable, false);
  });

  it("passes python worker self-test and read-only scan", () => {
    const worker = path.join(__dirname, "..", "lib", "esp-node-worker.py");
    const selfOut = execFileSync("python3", [worker, "self-test"], { encoding: "utf8" });
    const selfJson = JSON.parse(selfOut.trim());
    assert.equal(selfJson.ok, true);
    assert.equal(selfJson.slip, "ok");

    const scanOut = execFileSync("python3", [worker, "scan"], { encoding: "utf8" });
    const scanJson = JSON.parse(scanOut.trim());
    assert.equal(scanJson.ok, true);
    assert.ok(Array.isArray(scanJson.ports));
  });

  it("stores firmware, downloads parts, and fetches ESP Web Tools manifest.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "esp-fw-test-"));
    const mockServer = http.createServer((req, res) => {
      if (req.url === "/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: "Demo ESP32",
            builds: [
              {
                chipFamily: "ESP32",
                parts: [
                  { path: "/boot.bin", offset: 4096 },
                  { path: "/app.bin", offset: 65536 },
                ],
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/boot.bin") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from([0xe9, 0x01, 0x02, 0x03]));
        return;
      }
      if (req.url === "/app.bin") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(Buffer.from("HELLO_ESP32_APP"));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = mockServer.address().port;

    try {
      const safeStore = createFirmwareStore({ dataDir: tmpDir });
      await assert.rejects(() => safeStore.fetchFromUrl(`http://127.0.0.1:${port}/manifest.json`), /Blocked/);
      await assert.rejects(() => safeStore.fetchFromUrl("http://169.254.169.254/latest.bin"), /Blocked/);

      const store = createFirmwareStore({ dataDir: tmpDir, allowPrivateUrls: true });
      const uploaded = store.saveFirmware({
        name: "Blink.bin",
        filename: "blink.bin",
        buffer: Buffer.from([0xe9, 0xaa, 0xbb, 0xcc]),
        chipHint: "ESP8266",
        defaultOffset: "0x0",
      });
      assert.equal(uploaded.size, 4);
      assert.equal(uploaded.sha256.length, 64);

      const fetched = await store.fetchFromUrl(`http://127.0.0.1:${port}/manifest.json`);
      assert.equal(fetched.name, "Demo ESP32");
      assert.equal(fetched.chipHint, "ESP32");
      assert.equal(fetched.parts.length, 2);
      assert.equal(fetched.parts[0].offset, "0x1000");
      assert.equal(fetched.parts[1].offset, "0x10000");

      assert.equal(store.listFirmware().length, 2);
      assert.equal(store.deleteFirmware(uploaded.id), true);
      assert.equal(store.listFirmware().length, 1);
    } finally {
      await new Promise((r) => mockServer.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("serves API, blocks protected ports, runs mocked cluster flash/serial, and proxies Wi-Fi OTA", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "esp-app-test-"));
    let otaReceived = null;

    const otaServer = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        otaReceived = { url: req.url, contentType: req.headers["content-type"], bytes: Buffer.concat(chunks).length };
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Update Successful");
      });
    });
    await new Promise((r) => otaServer.listen(0, "127.0.0.1", r));
    const otaPort = otaServer.address().port;

    const remoteJobs = new Map();
    const fetchFn = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith(`http://127.0.0.1:${otaPort}/`)) {
        return globalThis.fetch(url, init);
      }
      if (u.includes("/api/files") && init.method === "PUT") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (u.includes("/api/files") && init.method === "DELETE") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (u.includes("/api/exec") && init.method === "POST") {
        const body = JSON.parse(init.body || "{}");
        const cmd = String(body.command || "");
        if (cmd.includes(" scan")) {
          const scanObj = u.includes("192.0.2.11")
            ? {
                ok: true,
                platform: "linux",
                pythonVersion: "3.10.12",
                esptool: { available: false, version: null },
                ports: [
                  {
                    port: "/dev/ttyUSB0",
                    name: "ttyUSB0",
                    byId: ["usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus-if00-port0"],
                    vendorId: "10c4",
                    productId: "ea60",
                    writable: true,
                  },
                ],
              }
            : {
                ok: true,
                platform: "linux",
                pythonVersion: "3.14.4",
                esptool: { available: true, version: "esptool.py v4.8.1" },
                ports: [
                  {
                    port: "/dev/ttyUSB1",
                    name: "ttyUSB1",
                    byId: ["usb-Silicon_Labs_CP2102_USB_to_UART-if00-port0"],
                    vendorId: "10c4",
                    productId: "ea60",
                    product: "CP2102 USB to UART Bridge Controller",
                    writable: true,
                  },
                ],
              };
          return { ok: true, status: 200, json: async () => ({ ok: true, stdout: JSON.stringify(scanObj) }) };
        }
        if (cmd.includes(" chip-info")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              stdout: JSON.stringify({ ok: true, engine: "esptool", chip: "ESP32-D0WD-V3", mac: "aa:bb:cc:dd:ee:ff", flashSize: "4MB" }),
            }),
          };
        }
        if (cmd.includes(" flash ") || cmd.includes("'flash'")) {
          if (body.async) {
            const jid = "remote_flash_1";
            remoteJobs.set(jid, {
              jobId: jid,
              status: "completed",
              exitCode: 0,
              stdout: [
                JSON.stringify({ type: "log", line: "Chip is ESP32-D0WD-V3" }),
                JSON.stringify({ type: "progress", pct: 50 }),
                JSON.stringify({ type: "progress", pct: 100 }),
                JSON.stringify({ type: "done", ok: true, engine: "esptool", chip: "ESP32-D0WD-V3" }),
              ].join("\n"),
              stderr: "",
            });
            return { ok: true, status: 200, json: async () => ({ ok: true, jobId: jid }) };
          }
        }
        if ((cmd.includes(" monitor ") || cmd.includes("'monitor'")) && body.async) {
          const jid = "remote_mon_1";
          remoteJobs.set(jid, {
            jobId: jid,
            status: "running",
            stdout: "[monitor] connected /dev/ttyUSB1 @ 115200 baud\nESP-ROM:esp32\n",
            stderr: "",
          });
          return { ok: true, status: 200, json: async () => ({ ok: true, jobId: jid }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, stdout: "" }) };
      }
      if (u.includes("/api/jobs/")) {
        const jid = u.split("/api/jobs/")[1];
        if (init.method === "DELETE") {
          const j = remoteJobs.get(jid);
          if (j) j.status = "killed";
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        const j = remoteJobs.get(jid) || { jobId: jid, status: "completed", exitCode: 0, stdout: "" };
        return { ok: true, status: 200, json: async () => j };
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const app = createEspFlasherApp({
      port: 0,
      httpsPort: 0,
      disableMqtt: true,
      autoScan: false,
      dataDir: tmpDir,
      initialPeers: [
        { id: "node-esp", platform: "linux", lanIp: "192.0.2.10", agentPort: 8080 },
        { id: "server-1", platform: "linux", lanIp: "192.0.2.11", agentPort: 8088 },
      ],
      fetchFn,
    });

    const started = await app.start();
    const base = `http://127.0.0.1:${started.port}/esp-flasher`;

    try {
      const healthRes = await globalThis.fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.app, "esp-flasher");

      // Vendor esptool-js bundle is served cleanly
      const vendorRes = await globalThis.fetch(`${base}/vendor/esptool-js.bundle.mjs`);
      assert.equal(vendorRes.status, 200);
      assert.match(vendorRes.headers.get("content-type") || "", /javascript/);

      // Scan fleet
      const scanRes = await globalThis.fetch(`${base}/api/devices/scan`, { method: "POST" });
      const scan = await scanRes.json();
      assert.equal(scan.devices.length, 2);
      const zigbee = scan.devices.find((d) => d.nodeId === "server-1");
      assert.equal(zigbee.protected, true);

      // Upload firmware
      const upRes = await globalThis.fetch(`${base}/api/firmware/upload`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": "wled_test.bin",
          "X-Chip-Hint": "ESP32",
          "X-Offset": "0x10000",
        },
        body: Buffer.from([0xe9, 0x01, 0x02, 0x03, 0x04]),
      });
      assert.equal(upRes.status, 201);
      const upData = await upRes.json();
      const fwId = upData.firmware.id;

      // Protected device flash must return 403
      const blockedRes = await globalThis.fetch(`${base}/api/flash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "server-1", port: "/dev/ttyUSB0", firmwareId: fwId }),
      });
      assert.equal(blockedRes.status, 403);

      // Probe ESP device
      const probeRes = await globalThis.fetch(`${base}/api/devices/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "node-esp", port: "/dev/ttyUSB1" }),
      });
      assert.equal(probeRes.status, 200);
      const probe = await probeRes.json();
      assert.equal(probe.chip, "ESP32-D0WD-V3");

      // Flash ESP device
      const flashRes = await globalThis.fetch(`${base}/api/flash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "node-esp", port: "/dev/ttyUSB1", firmwareId: fwId }),
      });
      assert.equal(flashRes.status, 202);
      const flashStart = await flashRes.json();
      await new Promise((r) => setTimeout(r, 500));
      const jobRes = await globalThis.fetch(`${base}/api/jobs/${flashStart.job.jobId}`);
      const job = await jobRes.json();
      assert.equal(job.status, "completed");
      assert.equal(job.pct, 100);
      assert.equal(job.chip, "ESP32-D0WD-V3");

      // Wi-Fi OTA proxy flash
      const otaRes = await globalThis.fetch(`${base}/api/ota/flash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: `127.0.0.1:${otaPort}`, protocol: "wled", firmwareId: fwId }),
      });
      assert.equal(otaRes.status, 200);
      const otaJson = await otaRes.json();
      assert.equal(otaJson.ok, true);
      assert.equal(otaReceived.url, "/update");
      assert.ok(otaReceived.bytes > 5);

      // Serial monitor lifecycle
      const serStart = await globalThis.fetch(`${base}/api/serial/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: "node-esp", port: "/dev/ttyUSB1", baud: 115200 }),
      });
      assert.equal(serStart.status, 201);
      const serData = await serStart.json();
      await new Promise((r) => setTimeout(r, 450));
      await globalThis.fetch(`${base}/api/serial/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: serData.session.sessionId, data: "help\r\n" }),
      });
      const serStop = await globalThis.fetch(`${base}/api/serial/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: serData.session.sessionId }),
      });
      assert.equal(serStop.status, 200);

      // History recorded both cluster and wifi-ota
      const histRes = await globalThis.fetch(`${base}/api/history`);
      const hist = await histRes.json();
      assert.ok(hist.history.length >= 2);
    } finally {
      await app.stop();
      await new Promise((r) => otaServer.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
