"use strict";

const { execFile, spawn } = require("child_process");
const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { classifyUsbDevice } = require("./device-classifier");

const WORKER_LOCAL_PATH = path.join(__dirname, "esp-node-worker.py");
const WORKER_REMOTE_REL = ".cluster/esp-flasher/esp-node-worker.py";
const MAX_STORED_JOBS = 40;

function readPeersFile(peersPath) {
  const p = peersPath || path.join(os.homedir(), ".cluster", "peers.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed.nodes) ? parsed.nodes : [];
  } catch {
    return [];
  }
}

function loadClusterToken(explicitToken) {
  if (explicitToken) return explicitToken;
  if (process.env.CLUSTER_TOKEN) return process.env.CLUSTER_TOKEN;
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".cluster", "node.env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^(?:export\s+)?CLUSTER_TOKEN=(.+)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch {}
  return "";
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function parseOffsetHex(val, fallback = "0x0") {
  const s = String(val === undefined || val === null || val === "" ? fallback : val).trim().toLowerCase();
  const n = s.startsWith("0x") ? parseInt(s, 16) : parseInt(s, 10);
  if (!Number.isFinite(n) || n < 0) {
    throw Object.assign(new Error(`Invalid flash offset: ${val}`), { statusCode: 400 });
  }
  return "0x" + n.toString(16);
}

function createClusterUsbManager({
  nodeId = os.hostname().replace(/\.local$/i, ""),
  peersPath = null,
  initialPeers = null,
  clusterToken = "",
  firmwareStore,
  bus = null,
  fetchFn = null,
  execLocalFn = null,
  spawnLocalFn = null,
} = {}) {
  const emitter = new EventEmitter();
  const doFetch = fetchFn || globalThis.fetch;
  const token = loadClusterToken(clusterToken);
  const stagedWorkerHashes = new Map();
  const jobs = new Map();
  const serialSessions = new Map();

  let workerSource = "";
  let workerHash = "";
  try {
    workerSource = fs.readFileSync(WORKER_LOCAL_PATH, "utf8");
    workerHash = crypto.createHash("sha256").update(workerSource).digest("hex");
  } catch {}

  let lastScan = {
    scannedAt: null,
    scanning: false,
    nodes: [],
    devices: [],
  };

  function getPeers() {
    if (Array.isArray(initialPeers)) return initialPeers;
    const list = readPeersFile(peersPath);
    if (list.length) return list;
    return [
      {
        id: nodeId,
        platform: process.platform === "darwin" ? "macos" : "linux",
        osName: os.hostname(),
        lanIp: "127.0.0.1",
        agentPort: parseInt(process.env.CLUSTER_AGENT_PORT || "8080", 10) || 8080,
        roles: ["worker"],
      },
    ];
  }

  function findPeer(targetNodeId) {
    const clean = String(targetNodeId || "").trim();
    const peers = getPeers();
    const peer = peers.find((p) => p && p.id === clean);
    if (!peer) {
      throw Object.assign(new Error(`Unknown cluster node: ${clean}`), { statusCode: 404 });
    }
    return peer;
  }

  function peerBaseUrl(peer) {
    const host = peer.lanIp && peer.lanIp !== "unknown" ? peer.lanIp : peer.tailscaleIp || peer.mdnsHost;
    const port = Number(peer.agentPort || 8080);
    if (!host) throw Object.assign(new Error(`No reachable host for ${peer.id}`), { statusCode: 503 });
    return `http://${host}:${port}`;
  }

  async function agentRequest(peer, method, reqPath, body = null, timeoutMs = 15000) {
    const url = `${peerBaseUrl(peer)}${reqPath}`;
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== null) headers["Content-Type"] = "application/json";
    const res = await doFetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.error || data.message || `Agent HTTP ${res.status}`;
      throw Object.assign(new Error(`${peer.id}: ${msg}`), { statusCode: res.status >= 400 ? res.status : 502 });
    }
    return data;
  }

  function isLocalPeer(peer) {
    return peer && peer.id === nodeId && !Array.isArray(initialPeers);
  }

  function runLocalWorker(args, timeoutMs = 20000) {
    if (execLocalFn) return execLocalFn(args, timeoutMs);
    return new Promise((resolve, reject) => {
      execFile("python3", [WORKER_LOCAL_PATH, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && !stdout) {
          return reject(new Error(stderr || err.message));
        }
        resolve({ exitCode: err ? err.code || 1 : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
    });
  }

  async function ensureRemoteWorker(peer) {
    if (!workerSource) {
      workerSource = fs.readFileSync(WORKER_LOCAL_PATH, "utf8");
      workerHash = crypto.createHash("sha256").update(workerSource).digest("hex");
    }
    if (stagedWorkerHashes.get(peer.id) === workerHash) return;
    await agentRequest(
      peer,
      "PUT",
      `/api/files?path=${encodeURIComponent(WORKER_REMOTE_REL)}`,
      { content: workerSource, encoding: "utf8", mode: "755" },
      12000
    );
    stagedWorkerHashes.set(peer.id, workerHash);
  }

  async function runPeerExec(peer, command, { timeoutMs = 20000, isAsync = false } = {}) {
    return agentRequest(
      peer,
      "POST",
      "/api/exec",
      { command, timeoutMs, async: isAsync },
      Math.min(120000, timeoutMs + 5000)
    );
  }

  async function scanSinglePeer(peer) {
    const baseNode = {
      nodeId: peer.id,
      platform: peer.platform || "linux",
      osName: peer.osName || peer.model || peer.id,
      online: false,
      esptool: { available: false, version: null },
      pythonVersion: null,
      portCount: 0,
      error: null,
    };

    if (peer.platform === "android") {
      try {
        const res = await runPeerExec(
          peer,
          "curl -s --max-time 2 http://127.0.0.1:8765/radio/status 2>/dev/null || echo '{}'",
          { timeoutMs: 6000 }
        );
        baseNode.online = true;
        let parsed = {};
        try {
          parsed = JSON.parse(String(res.stdout || "{}").trim() || "{}");
        } catch {}
        const usbList = Array.isArray(parsed.usbDevices) ? parsed.usbDevices : [];
        const devices = usbList.map((u) =>
          classifyUsbDevice({
            port: u.deviceName || "usb-otg",
            name: u.deviceName || "usb-otg",
            vendorId: u.vendorId || "",
            productId: u.productId || "",
            manufacturer: u.manufacturer || "",
            product: u.productName || "",
            writable: false,
            flashable: false,
            androidOtg: true,
          })
        ).map((d) => ({
          ...d,
          nodeId: peer.id,
          nodePlatform: "android",
          esptoolAvailable: false,
          androidNote: "Android USB-OTG detected (read-only; plug ESP into a Linux/macOS cluster node or browser USB to flash)",
        }));
        baseNode.portCount = devices.length;
        return { node: baseNode, devices };
      } catch (err) {
        baseNode.error = err.message;
        return { node: baseNode, devices: [] };
      }
    }

    try {
      let stdout = "";
      if (isLocalPeer(peer)) {
        const r = await runLocalWorker(["scan"], 10000);
        stdout = r.stdout;
      } else {
        await ensureRemoteWorker(peer);
        const r = await runPeerExec(peer, `python3 ${shellQuote(`$HOME/${WORKER_REMOTE_REL}`)} scan`.replace(/'\$HOME\/([^']+)'/, '"$HOME/$1"'), {
          timeoutMs: 12000,
        });
        stdout = r.stdout || "";
      }

      const jsonLine = String(stdout)
        .trim()
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.trim().startsWith("{"));
      if (!jsonLine) {
        throw new Error("Worker scan returned no JSON");
      }
      const scanData = JSON.parse(jsonLine);
      baseNode.online = true;
      baseNode.pythonVersion = scanData.pythonVersion || null;
      baseNode.esptool = scanData.esptool || { available: false, version: null };

      const rawPorts = Array.isArray(scanData.ports) ? scanData.ports : [];
      const devices = rawPorts.map((raw) => {
        const classified = classifyUsbDevice(raw);
        return {
          ...classified,
          nodeId: peer.id,
          nodePlatform: peer.platform || scanData.platform || "linux",
          esptoolAvailable: Boolean(baseNode.esptool.available),
          esptoolVersion: baseNode.esptool.version || null,
        };
      });
      baseNode.portCount = devices.length;
      return { node: baseNode, devices };
    } catch (err) {
      baseNode.error = err.message;
      return { node: baseNode, devices: [] };
    }
  }

  async function scanFleet({ force = false } = {}) {
    if (lastScan.scanning && !force) {
      return lastScan;
    }
    lastScan = { ...lastScan, scanning: true };
    const peers = getPeers();
    const results = await Promise.all(peers.map((p) => scanSinglePeer(p)));

    const nodes = results.map((r) => r.node);
    const devices = results.flatMap((r) => r.devices).sort((a, b) => {
      if (a.protected !== b.protected) return a.protected ? 1 : -1;
      const rank = { high: 0, medium: 1, low: 2, protected: 3 };
      const ra = rank[a.espLikelihood] !== undefined ? rank[a.espLikelihood] : 2;
      const rb = rank[b.espLikelihood] !== undefined ? rank[b.espLikelihood] : 2;
      if (ra !== rb) return ra - rb;
      return `${a.nodeId}:${a.port}`.localeCompare(`${b.nodeId}:${b.port}`);
    });

    lastScan = {
      scannedAt: new Date().toISOString(),
      scanning: false,
      nodes,
      devices,
    };
    emitter.emit("scan", lastScan);
    emitter.emit("change");
    return lastScan;
  }

  async function assertPortAllowed(targetNodeId, port, allowProtected = false) {
    const cleanPort = String(port || "").trim();
    if (!cleanPort) throw Object.assign(new Error("Missing serial port"), { statusCode: 400 });
    if (allowProtected) return null;

    let match = lastScan.devices.find((d) => d.nodeId === targetNodeId && d.port === cleanPort);
    if (!match) {
      const peer = findPeer(targetNodeId);
      const single = await scanSinglePeer(peer);
      match = single.devices.find((d) => d.port === cleanPort);
    }
    if (match && match.protected) {
      throw Object.assign(
        new Error(`Refusing operation on protected USB device ${targetNodeId}:${cleanPort} (${match.protectionReason || "Protected hardware"})`),
        { statusCode: 403 }
      );
    }
    if (match && match.androidOtg) {
      throw Object.assign(
        new Error("Android USB-OTG ports cannot be flashed directly from Termux; move ESP to a Linux/macOS node or Browser USB"),
        { statusCode: 400 }
      );
    }
    return match || null;
  }

  function createJobRecord({ kind, nodeId: targetNodeId, port = null, firmwareName = null, baud = null }) {
    const jobId = `job_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const job = {
      jobId,
      kind,
      nodeId: targetNodeId,
      port,
      firmwareName,
      baud,
      status: "running",
      pct: 0,
      chip: "",
      engine: "",
      logs: [],
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      _cancel: null,
    };
    jobs.set(jobId, job);
    // Prune old completed jobs
    const all = Array.from(jobs.values());
    if (all.length > MAX_STORED_JOBS) {
      const done = all.filter((j) => j.status !== "running");
      for (let i = 0; i < done.length && jobs.size > MAX_STORED_JOBS; i += 1) {
        jobs.delete(done[i].jobId);
      }
    }
    emitter.emit("job", sanitizeJob(job));
    emitter.emit("change");
    return job;
  }

  function sanitizeJob(job) {
    if (!job) return null;
    const { _cancel, ...rest } = job;
    return { ...rest, logs: rest.logs.slice(-200) };
  }

  function pushJobLog(job, line) {
    if (!line) return;
    job.logs.push(String(line));
    if (job.logs.length > 400) job.logs.shift();
  }

  function emitBusEvent(type, data) {
    if (bus && typeof bus.publishEvent === "function") {
      try {
        bus.publishEvent("pocketcloud/v1/esp-flasher/events", { type, ...data });
      } catch {}
    }
  }

  function handleWorkerLine(job, line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return;
    if (trimmed.startsWith("{")) {
      try {
        const evt = JSON.parse(trimmed);
        if (evt.type === "log" && evt.line) {
          pushJobLog(job, evt.line);
        } else if (evt.type === "progress" && typeof evt.pct === "number") {
          job.pct = Math.max(0, Math.min(100, evt.pct));
        } else if (evt.type === "done") {
          if (evt.chip) job.chip = evt.chip;
          if (evt.engine) job.engine = evt.engine;
          if (evt.ok) {
            job.pct = 100;
          } else if (evt.error) {
            job.error = evt.error;
            pushJobLog(job, `ERROR: ${evt.error}`);
          }
        }
        emitter.emit("job", sanitizeJob(job));
        return;
      } catch {}
    }
    pushJobLog(job, trimmed);
    emitter.emit("job", sanitizeJob(job));
  }

  async function probeDevice({ nodeId: targetNodeId, port, baud = 115200, allowProtected = false }) {
    const peer = findPeer(targetNodeId);
    await assertPortAllowed(targetNodeId, port, allowProtected);

    let stdout = "";
    if (isLocalPeer(peer)) {
      const r = await runLocalWorker(["chip-info", "--port", port, "--baud", String(baud)], 30000);
      stdout = r.stdout;
    } else {
      await ensureRemoteWorker(peer);
      const cmd = `python3 "$HOME/${WORKER_REMOTE_REL}" chip-info --port ${shellQuote(port)} --baud ${Number(baud) || 115200}`;
      const r = await runPeerExec(peer, cmd, { timeoutMs: 30000 });
      stdout = r.stdout || "";
    }

    const jsonLine = String(stdout)
      .trim()
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.trim().startsWith("{"));
    if (!jsonLine) {
      throw Object.assign(new Error("Probe returned no JSON response"), { statusCode: 502 });
    }
    const parsed = JSON.parse(jsonLine);
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.error || "Probe failed"), { statusCode: 502 });
    }
    return { nodeId: targetNodeId, ...parsed };
  }

  async function resetDevice({ nodeId: targetNodeId, port, allowProtected = false }) {
    const peer = findPeer(targetNodeId);
    await assertPortAllowed(targetNodeId, port, allowProtected);

    let stdout = "";
    if (isLocalPeer(peer)) {
      const r = await runLocalWorker(["reset", "--port", port], 10000);
      stdout = r.stdout;
    } else {
      await ensureRemoteWorker(peer);
      const cmd = `python3 "$HOME/${WORKER_REMOTE_REL}" reset --port ${shellQuote(port)}`;
      const r = await runPeerExec(peer, cmd, { timeoutMs: 10000 });
      stdout = r.stdout || "";
    }
    const jsonLine = String(stdout).trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
    const parsed = jsonLine ? JSON.parse(jsonLine) : { ok: true };
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.error || "Reset failed"), { statusCode: 502 });
    }
    return { nodeId: targetNodeId, ...parsed };
  }

  async function runWorkerJobOnPeer(peer, job, workerArgs, cleanupFn = null, onFinished = null) {
    if (isLocalPeer(peer) && !spawnLocalFn && execLocalFn) {
      try {
        const res = await execLocalFn(workerArgs, 120000);
        for (const line of String(res.stdout || "").split(/\r?\n/)) {
          handleWorkerLine(job, line);
        }
        job.status = res.exitCode === 0 && !job.error ? "completed" : "failed";
        if (job.status === "failed" && !job.error) job.error = res.stderr || "Worker failed";
      } catch (err) {
        job.status = "failed";
        job.error = err.message;
      } finally {
        job.finishedAt = new Date().toISOString();
        if (cleanupFn) await cleanupFn().catch(() => {});
        if (onFinished) onFinished(job);
        emitter.emit("job", sanitizeJob(job));
        emitter.emit("change");
      }
      return;
    }

    if (isLocalPeer(peer)) {
      const spawner = spawnLocalFn || spawn;
      const proc = spawner("python3", [WORKER_LOCAL_PATH, ...workerArgs], { stdio: ["ignore", "pipe", "pipe"] });
      job._cancel = () => {
        try { proc.kill("SIGTERM"); } catch {}
      };
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) handleWorkerLine(job, l);
      });
      proc.stderr.on("data", (chunk) => {
        for (const l of chunk.toString("utf8").split(/\r?\n/)) {
          if (l.trim()) pushJobLog(job, l);
        }
        emitter.emit("job", sanitizeJob(job));
      });
      proc.on("close", async (code) => {
        if (buf.trim()) handleWorkerLine(job, buf);
        if (job.status === "running") {
          job.status = code === 0 && !job.error ? "completed" : "failed";
          if (job.status === "failed" && !job.error) {
            job.error = `Worker exited with code ${code}`;
          }
        }
        job.finishedAt = new Date().toISOString();
        if (cleanupFn) await cleanupFn().catch(() => {});
        if (onFinished) onFinished(job);
        emitter.emit("job", sanitizeJob(job));
        emitter.emit("change");
      });
      return;
    }

    // Remote cluster-agent async job polling
    try {
      await ensureRemoteWorker(peer);
      const quotedArgs = workerArgs.map((a) => shellQuote(a)).join(" ");
      const cmd = `python3 "$HOME/${WORKER_REMOTE_REL}" ${quotedArgs}`;
      const startRes = await runPeerExec(peer, cmd, { timeoutMs: 300000, isAsync: true });
      const remoteJobId = startRes.jobId;
      if (!remoteJobId) throw new Error("Remote agent did not return jobId");

      let cancelled = false;
      let stdoutOffset = 0;
      let stderrOffset = 0;
      let lineCarry = "";

      job._cancel = async () => {
        cancelled = true;
        try {
          await agentRequest(peer, "DELETE", `/api/jobs/${remoteJobId}`, null, 5000);
        } catch {}
      };

      const pollLoop = async () => {
        while (!cancelled && job.status === "running") {
          await new Promise((r) => setTimeout(r, 350));
          try {
            const st = await agentRequest(peer, "GET", `/api/jobs/${remoteJobId}`, null, 8000);
            const out = String(st.stdout || "");
            if (out.length > stdoutOffset) {
              const delta = lineCarry + out.slice(stdoutOffset);
              stdoutOffset = out.length;
              const lines = delta.split(/\r?\n/);
              lineCarry = lines.pop();
              for (const l of lines) handleWorkerLine(job, l);
            }
            const errText = String(st.stderr || "");
            if (errText.length > stderrOffset) {
              const errDelta = errText.slice(stderrOffset);
              stderrOffset = errText.length;
              for (const l of errDelta.split(/\r?\n/)) {
                if (l.trim()) pushJobLog(job, l);
              }
              emitter.emit("job", sanitizeJob(job));
            }
            if (st.status === "completed" || st.status === "failed" || st.status === "killed" || st.status === "timed_out") {
              if (lineCarry.trim()) handleWorkerLine(job, lineCarry);
              if (job.status === "running") {
                job.status = st.exitCode === 0 && !job.error ? "completed" : st.status === "killed" ? "cancelled" : "failed";
                if (job.status === "failed" && !job.error) {
                  job.error = `Remote job ended with ${st.status} (exit ${st.exitCode})`;
                }
              }
              break;
            }
          } catch (err) {
            pushJobLog(job, `Poll warning: ${err.message}`);
          }
        }
        job.finishedAt = new Date().toISOString();
        if (cleanupFn) await cleanupFn().catch(() => {});
        if (onFinished) onFinished(job);
        emitter.emit("job", sanitizeJob(job));
        emitter.emit("change");
      };
      pollLoop();
    } catch (err) {
      job.status = "failed";
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      if (cleanupFn) await cleanupFn().catch(() => {});
      if (onFinished) onFinished(job);
      emitter.emit("job", sanitizeJob(job));
      emitter.emit("change");
    }
  }

  async function startFlashJob({
    nodeId: targetNodeId,
    port,
    firmwareId = null,
    inlineBase64 = null,
    inlineFilename = "firmware.bin",
    offset = null,
    parts = null,
    baud = 460800,
    eraseAll = false,
    flashMode = "keep",
    flashFreq = "keep",
    flashSize = "detect",
    allowProtected = false,
  }) {
    const peer = findPeer(targetNodeId);
    await assertPortAllowed(targetNodeId, port, allowProtected);

    let resolvedParts = [];
    let fwName = inlineFilename;
    if (firmwareId) {
      const entry = firmwareStore.getFirmware(firmwareId);
      if (!entry) throw Object.assign(new Error(`Firmware not found: ${firmwareId}`), { statusCode: 404 });
      fwName = entry.name;
      const entryParts = Array.isArray(entry.parts) && entry.parts.length ? entry.parts : [{ index: 0, offset: entry.defaultOffset }];
      for (let i = 0; i < entryParts.length; i += 1) {
        const bufInfo = firmwareStore.getFirmwareBuffer(firmwareId, i);
        if (!bufInfo) throw Object.assign(new Error(`Missing firmware part ${i}`), { statusCode: 404 });
        const useOffset = i === 0 && offset ? parseOffsetHex(offset) : parseOffsetHex(bufInfo.part.offset || "0x0");
        resolvedParts.push({ offset: useOffset, buffer: bufInfo.buffer, filename: bufInfo.part.filename });
      }
    } else if (Array.isArray(parts) && parts.length > 0) {
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        const buf = Buffer.from(String(p.base64 || ""), "base64");
        if (!buf.length) throw Object.assign(new Error(`Part ${i} is empty`), { statusCode: 400 });
        resolvedParts.push({ offset: parseOffsetHex(p.offset || "0x0"), buffer: buf, filename: p.filename || `part-${i}.bin` });
      }
    } else if (inlineBase64) {
      const buf = Buffer.from(String(inlineBase64), "base64");
      if (!buf.length) throw Object.assign(new Error("Empty firmware data"), { statusCode: 400 });
      resolvedParts.push({ offset: parseOffsetHex(offset || "0x0"), buffer: buf, filename: inlineFilename || "firmware.bin" });
    } else {
      throw Object.assign(new Error("Specify firmwareId or firmware binary data"), { statusCode: 400 });
    }

    const job = createJobRecord({
      kind: "flash",
      nodeId: targetNodeId,
      port,
      firmwareName: fwName,
      baud: Number(baud) || 460800,
    });
    const startedMs = Date.now();
    pushJobLog(job, `Staging ${resolvedParts.length} firmware part(s) to ${targetNodeId}:${port}...`);

    const stagePaths = [];
    const partArgs = [];
    try {
      for (let i = 0; i < resolvedParts.length; i += 1) {
        const p = resolvedParts[i];
        if (isLocalPeer(peer)) {
          const dir = path.join(os.homedir(), ".cluster", "esp-flasher", "staging");
          fs.mkdirSync(dir, { recursive: true });
          const abs = path.join(dir, `${job.jobId}-${i}.bin`);
          fs.writeFileSync(abs, p.buffer);
          stagePaths.push(abs);
          partArgs.push("--part", `${p.offset}=${abs}`);
        } else {
          const rel = `.cluster/esp-flasher/staging/${job.jobId}-${i}.bin`;
          await agentRequest(
            peer,
            "PUT",
            `/api/files?path=${encodeURIComponent(rel)}`,
            { content: p.buffer.toString("base64"), encoding: "base64" },
            30000
          );
          stagePaths.push(rel);
          const remoteHomePrefix = peer.platform === "macos" ? `/Users/${path.basename(os.homedir())}` : null;
          // Resolve $HOME dynamically via shell command wrapper or pass relative path from $HOME (cluster-agent runs in $HOME)
          partArgs.push("--part", `${p.offset}=${rel}`);
          void remoteHomePrefix;
        }
      }
    } catch (err) {
      job.status = "failed";
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      emitter.emit("job", sanitizeJob(job));
      throw err;
    }

    const workerArgs = [
      "flash",
      "--port", port,
      "--baud", String(Number(baud) || 460800),
      "--flash-mode", String(flashMode || "keep"),
      "--flash-freq", String(flashFreq || "keep"),
      "--flash-size", String(flashSize || "detect"),
      "--after", "hard_reset",
      ...(eraseAll ? ["--erase-all"] : []),
      ...partArgs,
    ];

    const cleanupFn = async () => {
      for (const sp of stagePaths) {
        if (isLocalPeer(peer)) {
          fs.rmSync(sp, { force: true });
        } else {
          await agentRequest(peer, "DELETE", `/api/files?path=${encodeURIComponent(sp)}`, null, 5000).catch(() => {});
        }
      }
    };

    const onFinished = (doneJob) => {
      const rec = firmwareStore.recordHistory({
        mode: "cluster",
        nodeId: targetNodeId,
        port,
        chip: doneJob.chip,
        firmwareName: fwName,
        firmwareId,
        offset: resolvedParts.map((p) => p.offset).join(", "),
        baud: Number(baud) || 460800,
        ok: doneJob.status === "completed",
        error: doneJob.error,
        durationMs: Date.now() - startedMs,
      });
      emitBusEvent("flash", rec);
    };

    runWorkerJobOnPeer(peer, job, workerArgs, cleanupFn, onFinished);
    return sanitizeJob(job);
  }

  async function startEraseJob({ nodeId: targetNodeId, port, baud = 460800, allowProtected = false }) {
    const peer = findPeer(targetNodeId);
    await assertPortAllowed(targetNodeId, port, allowProtected);

    const job = createJobRecord({
      kind: "erase",
      nodeId: targetNodeId,
      port,
      firmwareName: "(erase flash)",
      baud: Number(baud) || 460800,
    });
    const workerArgs = ["erase", "--port", port, "--baud", String(Number(baud) || 460800)];
    runWorkerJobOnPeer(peer, job, workerArgs, null, null);
    return sanitizeJob(job);
  }

  async function installEsptoolOnNode(targetNodeId) {
    const peer = findPeer(targetNodeId);
    if (peer.platform === "android") {
      throw Object.assign(new Error("esptool installation is only needed on Linux/macOS USB host nodes"), { statusCode: 400 });
    }
    const job = createJobRecord({
      kind: "install-esptool",
      nodeId: targetNodeId,
      firmwareName: "esptool (Python venv)",
    });

    const installCmd = [
      'mkdir -p "$HOME/.cluster/esp-flasher"',
      'if python3 -m venv "$HOME/.cluster/esp-flasher/venv" 2>/dev/null; then',
      '  "$HOME/.cluster/esp-flasher/venv/bin/pip" install --upgrade pip esptool',
      "else",
      '  python3 -m pip install --user --upgrade --break-system-packages esptool 2>/dev/null || python3 -m pip install --user --upgrade esptool',
      "fi",
    ].join("\n");

    const finishHook = () => {
      scanFleet({ force: true }).catch(() => {});
    };

    if (isLocalPeer(peer)) {
      const spawner = spawnLocalFn || spawn;
      const proc = spawner("bash", ["-c", installCmd], { stdio: ["ignore", "pipe", "pipe"] });
      job._cancel = () => { try { proc.kill("SIGTERM"); } catch {} };
      const handleOut = (chunk) => {
        for (const l of chunk.toString("utf8").split(/\r?\n/)) {
          if (l.trim()) pushJobLog(job, l);
        }
        emitter.emit("job", sanitizeJob(job));
      };
      proc.stdout.on("data", handleOut);
      proc.stderr.on("data", handleOut);
      proc.on("close", (code) => {
        job.status = code === 0 ? "completed" : "failed";
        job.pct = code === 0 ? 100 : job.pct;
        if (code !== 0) job.error = `Install exited with code ${code}`;
        job.finishedAt = new Date().toISOString();
        finishHook();
        emitter.emit("job", sanitizeJob(job));
        emitter.emit("change");
      });
    } else {
      try {
        const res = await runPeerExec(peer, installCmd, { timeoutMs: 240000, isAsync: true });
        const remoteJobId = res.jobId;
        let outOff = 0;
        let errOff = 0;
        let cancelled = false;
        job._cancel = () => {
          cancelled = true;
          agentRequest(peer, "DELETE", `/api/jobs/${remoteJobId}`, null, 5000).catch(() => {});
        };
        (async () => {
          while (!cancelled && job.status === "running") {
            await new Promise((r) => setTimeout(r, 600));
            try {
              const st = await agentRequest(peer, "GET", `/api/jobs/${remoteJobId}`, null, 8000);
              const out = String(st.stdout || "");
              if (out.length > outOff) {
                for (const l of out.slice(outOff).split(/\r?\n/)) {
                  if (l.trim()) pushJobLog(job, l);
                }
                outOff = out.length;
                emitter.emit("job", sanitizeJob(job));
              }
              const errT = String(st.stderr || "");
              if (errT.length > errOff) {
                for (const l of errT.slice(errOff).split(/\r?\n/)) {
                  if (l.trim()) pushJobLog(job, l);
                }
                errOff = errT.length;
                emitter.emit("job", sanitizeJob(job));
              }
              if (st.status !== "running") {
                job.status = st.exitCode === 0 ? "completed" : "failed";
                if (job.status === "completed") job.pct = 100;
                else job.error = `Install ${st.status} (exit ${st.exitCode})`;
                break;
              }
            } catch {}
          }
          job.finishedAt = new Date().toISOString();
          finishHook();
          emitter.emit("job", sanitizeJob(job));
          emitter.emit("change");
        })();
      } catch (err) {
        job.status = "failed";
        job.error = err.message;
        job.finishedAt = new Date().toISOString();
        emitter.emit("job", sanitizeJob(job));
      }
    }

    return sanitizeJob(job);
  }

  async function cancelJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) throw Object.assign(new Error(`Job not found: ${jobId}`), { statusCode: 404 });
    if (job.status === "running") {
      job.status = "cancelled";
      if (job._cancel) await job._cancel();
      job.finishedAt = new Date().toISOString();
      emitter.emit("job", sanitizeJob(job));
      emitter.emit("change");
    }
    return sanitizeJob(job);
  }

  // --- Cluster Serial Monitor ---
  function sanitizeSession(s) {
    return {
      sessionId: s.sessionId,
      nodeId: s.nodeId,
      port: s.port,
      baud: s.baud,
      status: s.status,
      startedAt: s.startedAt,
      recentLines: s.recentLines.slice(-150),
    };
  }

  function appendSessionData(session, text) {
    if (!text) return;
    const chunks = String(text).split(/\r?\n/);
    for (const line of chunks) {
      if (line === "" && chunks.length > 1) continue;
      session.recentLines.push(line);
      if (session.recentLines.length > 500) session.recentLines.shift();
    }
    emitter.emit("serial-data", { sessionId: session.sessionId, text: String(text) });
  }

  async function startSerialMonitor({ nodeId: targetNodeId, port, baud = 115200, allowProtected = false }) {
    const peer = findPeer(targetNodeId);
    await assertPortAllowed(targetNodeId, port, allowProtected);

    const sessionId = `ser_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const session = {
      sessionId,
      nodeId: targetNodeId,
      port,
      baud: Number(baud) || 115200,
      status: "running",
      startedAt: new Date().toISOString(),
      recentLines: [],
      _send: null,
      _stop: null,
    };
    serialSessions.set(sessionId, session);

    if (isLocalPeer(peer)) {
      const spawner = spawnLocalFn || spawn;
      const proc = spawner("python3", [WORKER_LOCAL_PATH, "monitor", "--port", port, "--baud", String(session.baud)], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      session._send = async (dataStr) => {
        proc.stdin.write(dataStr);
      };
      session._stop = async () => {
        try { proc.kill("SIGTERM"); } catch {}
      };
      proc.stdout.on("data", (chunk) => appendSessionData(session, chunk.toString("utf8")));
      proc.stderr.on("data", (chunk) => appendSessionData(session, chunk.toString("utf8")));
      proc.on("close", () => {
        session.status = "stopped";
        emitter.emit("serial-status", sanitizeSession(session));
        emitter.emit("change");
      });
    } else {
      await ensureRemoteWorker(peer);
      const txRel = `.cluster/esp-flasher/mon-${sessionId}.tx`;
      const cmd = `mkdir -p "$HOME/.cluster/esp-flasher" && : > "$HOME/${txRel}" && python3 "$HOME/${WORKER_REMOTE_REL}" monitor --port ${shellQuote(port)} --baud ${session.baud} --tx-file "$HOME/${txRel}"`;
      const startRes = await runPeerExec(peer, cmd, { timeoutMs: 3600000, isAsync: true });
      const remoteJobId = startRes.jobId;
      let outOffset = 0;
      let errOffset = 0;
      let stopped = false;

      session._send = async (dataStr) => {
        const b64 = Buffer.from(String(dataStr), "utf8").toString("base64");
        await runPeerExec(peer, `printf '%s' ${shellQuote(b64)} | base64 -d >> "$HOME/${txRel}"`, { timeoutMs: 5000 });
      };
      session._stop = async () => {
        stopped = true;
        await agentRequest(peer, "DELETE", `/api/jobs/${remoteJobId}`, null, 5000).catch(() => {});
        await agentRequest(peer, "DELETE", `/api/files?path=${encodeURIComponent(txRel)}`, null, 5000).catch(() => {});
      };

      (async () => {
        while (!stopped && session.status === "running") {
          await new Promise((r) => setTimeout(r, 350));
          try {
            const st = await agentRequest(peer, "GET", `/api/jobs/${remoteJobId}`, null, 8000);
            const out = String(st.stdout || "");
            if (out.length > outOffset) {
              appendSessionData(session, out.slice(outOffset));
              outOffset = out.length;
            }
            const errT = String(st.stderr || "");
            if (errT.length > errOffset) {
              appendSessionData(session, errT.slice(errOffset));
              errOffset = errT.length;
            }
            if (st.status !== "running") {
              session.status = "stopped";
              break;
            }
          } catch {}
        }
        emitter.emit("serial-status", sanitizeSession(session));
        emitter.emit("change");
      })();
    }

    emitter.emit("serial-status", sanitizeSession(session));
    emitter.emit("change");
    return sanitizeSession(session);
  }

  async function sendSerialInput(sessionId, data) {
    const s = serialSessions.get(sessionId);
    if (!s) throw Object.assign(new Error(`Serial session not found: ${sessionId}`), { statusCode: 404 });
    if (s.status !== "running" || !s._send) {
      throw Object.assign(new Error("Serial session is not running"), { statusCode: 409 });
    }
    await s._send(String(data || ""));
    return { ok: true, sessionId };
  }

  async function stopSerialMonitor(sessionId) {
    const s = serialSessions.get(sessionId);
    if (!s) throw Object.assign(new Error(`Serial session not found: ${sessionId}`), { statusCode: 404 });
    s.status = "stopped";
    if (s._stop) await s._stop();
    emitter.emit("serial-status", sanitizeSession(s));
    emitter.emit("change");
    return sanitizeSession(s);
  }

  async function stopAll() {
    for (const s of serialSessions.values()) {
      if (s.status === "running" && s._stop) {
        await s._stop().catch(() => {});
        s.status = "stopped";
      }
    }
  }

  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    getScanSnapshot: () => lastScan,
    scanFleet,
    probeDevice,
    resetDevice,
    startFlashJob,
    startEraseJob,
    installEsptoolOnNode,
    listJobs: () => Array.from(jobs.values()).map(sanitizeJob).reverse(),
    getJob: (id) => sanitizeJob(jobs.get(id) || null),
    cancelJob,
    listSerialSessions: () => Array.from(serialSessions.values()).map(sanitizeSession),
    startSerialMonitor,
    sendSerialInput,
    stopSerialMonitor,
    stopAll,
  };
}

module.exports = {
  createClusterUsbManager,
};
