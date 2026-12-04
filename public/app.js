import { ESPLoader, Transport } from "./vendor/esptool-js.bundle.mjs";

const BASE = window.location.pathname.replace(/\/+$/, "").replace(/\/index\.html$/, "");
const apiUrl = (p) => `${BASE}${p.startsWith("/") ? p : "/" + p}`;

const $ = (id) => document.getElementById(id);

const state = {
  tab: "cluster",
  overview: null,
  selectedDevice: null, // { nodeId, port, ... }
  selectedFirmwareId: null,
  activeJobId: null,
  activeSerialSessionId: null,
  browser: {
    port: null,
    transport: null,
    chipName: "",
    mac: "",
    busy: false,
    serialRunning: false,
  },
};

function isIosBrowser() {
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function apiJson(path, opts = {}) {
  const res = await fetch(apiUrl(path), {
    ...opts,
    headers: {
      ...(opts.body && typeof opts.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function appendConsole(el, line) {
  if (!el) return;
  el.textContent += (el.textContent && !el.textContent.endsWith("\n") ? "\n" : "") + line;
  el.scrollTop = el.scrollHeight;
}

function setTab(tabName) {
  state.tab = tabName;
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  }
  $("panelCluster").classList.toggle("hidden", tabName !== "cluster");
  $("panelBrowser").classList.toggle("hidden", tabName !== "browser");
  $("panelOta").classList.toggle("hidden", tabName !== "ota");
}

function updateTopPills() {
  const hasWebSerial = typeof navigator !== "undefined" && "serial" in navigator;
  const isSecure = window.isSecureContext;
  const ios = isIosBrowser();
  const wsPill = $("webSerialPill");

  if (ios) {
    wsPill.textContent = "iOS: Use Cluster USB / OTA";
    wsPill.className = "pill warn";
    $("iosNotice").classList.remove("hidden");
  } else if (hasWebSerial && isSecure) {
    wsPill.textContent = "Web Serial: Ready";
    wsPill.className = "pill live";
    $("iosNotice").classList.add("hidden");
  } else if (!isSecure) {
    wsPill.textContent = "Web Serial: Needs HTTPS";
    wsPill.className = "pill warn";
    $("iosNotice").classList.add("hidden");
  } else {
    wsPill.textContent = "Web Serial: Chrome/Edge only";
    wsPill.className = "pill";
    $("iosNotice").classList.add("hidden");
  }

  const ov = state.overview;
  if (!isSecure && !ios) {
    const httpsTarget = (ov && ov.clusterHttpsOrigin) || `https://${window.location.hostname}:8443${BASE}/`;
    $("openHttpsBtn").href = httpsTarget.endsWith("/") ? httpsTarget : httpsTarget + "/";
    $("httpsBanner").classList.remove("hidden");
  } else {
    $("httpsBanner").classList.add("hidden");
  }

  if (ov) {
    $("versionPill").textContent = `v${ov.version || "1.0.0"}`;
    const mq = ov.mqtt || {};
    $("mqttPill").textContent = mq.connected ? `MQTT: ${mq.host || "live"}` : "MQTT: offline";
    $("mqttPill").className = mq.connected ? "pill live" : "pill";
  }
}

function renderNodesAndDevices() {
  const ov = state.overview;
  const scan = (ov && ov.scan) || { nodes: [], devices: [], scannedAt: null };

  if (scan.scannedAt) {
    const t = new Date(scan.scannedAt).toLocaleTimeString();
    $("scanTimePill").textContent = `Scanned ${t}`;
  }

  const nodeBar = $("nodeEsptoolBar");
  nodeBar.innerHTML = "";
  const usbNodes = (scan.nodes || []).filter((n) => n.platform !== "android");
  for (const n of usbNodes) {
    const wrap = document.createElement("div");
    wrap.className = "pill";
    if (!n.online) {
      wrap.className = "pill danger";
      wrap.textContent = `${n.nodeId}: offline`;
    } else if (n.esptool && n.esptool.available) {
      wrap.className = "pill live";
      wrap.textContent = `${n.nodeId}: esptool ready (${n.portCount})`;
    } else {
      wrap.innerHTML = `<span>${escapeHtml(n.nodeId)}: ROM fallback (${n.portCount})</span>`;
      const btn = document.createElement("button");
      btn.className = "btn btn-sm btn-sky";
      btn.style.minHeight = "24px";
      btn.style.padding = "2px 8px";
      btn.textContent = "+ esptool";
      btn.onclick = () => installEsptool(n.nodeId);
      wrap.appendChild(btn);
    }
    nodeBar.appendChild(wrap);
  }

  const list = $("clusterDevicesList");
  list.innerHTML = "";
  const devices = scan.devices || [];
  $("clusterEmpty").classList.toggle("hidden", devices.length > 0);

  for (const d of devices) {
    const card = document.createElement("div");
    const isSelected = state.selectedDevice && state.selectedDevice.nodeId === d.nodeId && state.selectedDevice.port === d.port;
    card.className = `dev-card${isSelected ? " selected" : ""}${d.protected ? " protected" : ""}`;

    let badgeHtml = `<span class="pill">Serial</span>`;
    if (d.protected) badgeHtml = `<span class="pill danger">🛡️ Protected</span>`;
    else if (d.androidOtg) badgeHtml = `<span class="pill warn">📱 Android OTG</span>`;
    else if (d.espLikelihood === "high") badgeHtml = `<span class="pill live">ESP Likely</span>`;
    else if (d.espLikelihood === "medium") badgeHtml = `<span class="pill sky">USB-UART</span>`;

    card.innerHTML = `
      <div class="between">
        <strong>${escapeHtml(d.nodeId)}</strong>
        ${badgeHtml}
      </div>
      <div class="mono" style="font-size:13px;color:#e2e8f0;">${escapeHtml(d.port)}</div>
      <div class="xs">${escapeHtml(d.usbChipLabel || d.displayName)}${d.vidPid ? ` · ${escapeHtml(d.vidPid)}` : ""}</div>
      ${d.protectionReason ? `<div class="xs" style="color:#fca5a5;">${escapeHtml(d.protectionReason)}</div>` : ""}
      ${d.androidNote ? `<div class="xs" style="color:#fcd34d;">${escapeHtml(d.androidNote)}</div>` : ""}
      ${!d.writable && !d.androidOtg && !d.protected ? `<div class="xs" style="color:#fca5a5;">Permission denied &mdash; run on <span class="mono">${escapeHtml(d.nodeId)}</span>:<br><code class="mono" style="color:#fde68a;">sudo ./scripts/fix-usb-serial-perms.sh</code></div>` : ""}
    `;
    card.onclick = () => {
      state.selectedDevice = d;
      $("clusterTargetInput").value = `${d.nodeId}:${d.port}`;
      renderNodesAndDevices();
    };
    list.appendChild(card);
  }
}

function getSelectedFirmware() {
  const list = (state.overview && state.overview.firmware) || [];
  return list.find((f) => f.id === state.selectedFirmwareId) || null;
}

function renderVault() {
  const ov = state.overview || {};
  const list = ov.firmware || [];
  const presets = ov.presets || [];

  $("vaultCountPill").textContent = String(list.length);
  const selected = getSelectedFirmware();
  $("selectedFwBadge").textContent = selected ? `Active: ${selected.name}` : "None selected";
  $("otaSelectedFwLabel").textContent = selected
    ? `Firmware: ${selected.name} (${formatBytes(selected.size)})`
    : "Select a firmware from the Vault first";

  const presetBox = $("presetChips");
  if (!presetBox.childElementCount && presets.length) {
    for (const p of presets) {
      const chip = document.createElement("button");
      chip.className = "chip";
      chip.textContent = `⬇ ${p.name}`;
      chip.title = p.note;
      chip.onclick = () => fetchPreset(p);
      presetBox.appendChild(chip);
    }
  }

  const vaultList = $("vaultList");
  vaultList.innerHTML = "";
  if (!list.length) {
    vaultList.innerHTML = `<div class="xs">Vault is empty. Upload a .bin or click a preset above.</div>`;
    return;
  }

  for (const fw of list) {
    const item = document.createElement("div");
    item.className = `fw-item${fw.id === state.selectedFirmwareId ? " selected" : ""}`;
    const partSummary = fw.parts && fw.parts.length > 1
      ? `${fw.parts.length} parts`
      : `offset ${fw.defaultOffset || "0x0"}`;
    item.innerHTML = `
      <div style="min-width:0;flex:1;">
        <div style="font-weight:700;font-size:13px;word-break:break-word;">${escapeHtml(fw.name)}</div>
        <div class="xs">${fw.chipHint ? `${escapeHtml(fw.chipHint)} · ` : ""}${formatBytes(fw.size)} · ${escapeHtml(partSummary)}</div>
        <div class="xs mono" style="font-size:11px;opacity:0.75;">sha256: ${escapeHtml((fw.sha256 || "").slice(0, 12))}</div>
      </div>
      <div class="row">
        <button class="btn btn-sm ${fw.id === state.selectedFirmwareId ? "btn-primary" : "btn-sky"} select-fw-btn">
          ${fw.id === state.selectedFirmwareId ? "✓ Active" : "Use"}
        </button>
        <a class="btn btn-sm" href="${apiUrl(`/api/firmware/${encodeURIComponent(fw.id)}/download`)}" download>⬇</a>
        <button class="btn btn-sm btn-danger del-fw-btn">✕</button>
      </div>
    `;
    item.querySelector(".select-fw-btn").onclick = () => {
      state.selectedFirmwareId = fw.id;
      $("browserOffsetInput").value = fw.defaultOffset || "0x0";
      renderVault();
    };
    item.querySelector(".del-fw-btn").onclick = async () => {
      await apiJson(`/api/firmware/${encodeURIComponent(fw.id)}`, { method: "DELETE" });
      if (state.selectedFirmwareId === fw.id) state.selectedFirmwareId = null;
      await refreshOverview();
    };
    vaultList.appendChild(item);
  }
}

function renderHistory() {
  const hist = (state.overview && state.overview.history) || [];
  const tbody = $("historyBody");
  if (!hist.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="xs">No flashes recorded yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = hist.slice(0, 20).map((h) => {
    const when = h.timestamp ? new Date(h.timestamp).toLocaleTimeString() : "";
    const statusPill = h.ok
      ? `<span class="pill live">OK</span>`
      : `<span class="pill danger" title="${escapeHtml(h.error || "")}">FAIL</span>`;
    return `
      <tr>
        <td class="xs">${escapeHtml(when)}</td>
        <td>${escapeHtml(h.mode)}</td>
        <td class="mono xs">${escapeHtml(`${h.nodeId || ""}${h.port ? ":" + h.port : ""}`)}</td>
        <td>${escapeHtml(h.firmwareName)}</td>
        <td>${statusPill}</td>
      </tr>
    `;
  }).join("");
}

function renderJobUpdate(job) {
  if (!job) return;
  if (state.activeJobId && job.jobId !== state.activeJobId) return;
  state.activeJobId = job.jobId;
  $("clusterProgressBar").style.width = `${job.pct || 0}%`;
  $("clusterJobPct").textContent = `${job.pct || 0}%`;
  $("clusterJobStatus").textContent = `${job.kind} (${job.nodeId}${job.port ? ":" + job.port : ""}) — ${job.status}${job.chip ? " · " + job.chip : ""}`;
  if (Array.isArray(job.logs)) {
    $("clusterConsole").textContent = job.logs.join("\n");
    $("clusterConsole").scrollTop = $("clusterConsole").scrollHeight;
  }
}

async function refreshOverview() {
  state.overview = await apiJson("/api/overview");
  if (!state.selectedFirmwareId && state.overview.firmware && state.overview.firmware.length) {
    state.selectedFirmwareId = state.overview.firmware[0].id;
  }
  updateTopPills();
  renderNodesAndDevices();
  renderVault();
  renderHistory();
}

async function scanFleet() {
  const btn = $("scanFleetBtn");
  btn.disabled = true;
  btn.textContent = "Scanning...";
  try {
    const scan = await apiJson("/api/devices/scan", { method: "POST" });
    if (state.overview) state.overview.scan = scan;
    renderNodesAndDevices();
  } catch (err) {
    appendConsole($("clusterConsole"), `Scan failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "🔄 Scan Fleet USB";
  }
}

async function installEsptool(nodeId) {
  $("clusterConsole").textContent = `Installing esptool on ${nodeId}...`;
  state.activeJobId = null;
  try {
    const res = await apiJson(`/api/nodes/${encodeURIComponent(nodeId)}/install-esptool`, { method: "POST" });
    state.activeJobId = res.job.jobId;
    renderJobUpdate(res.job);
  } catch (err) {
    appendConsole($("clusterConsole"), `Install failed: ${err.message}`);
  }
}

async function uploadFirmwareFile(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  const res = await fetch(apiUrl("/api/firmware/upload"), {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename": file.name,
      "X-Name": file.name,
      "X-Chip-Hint": $("vaultChipInput").value.trim(),
      "X-Offset": $("vaultOffsetInput").value.trim() || "0x0",
    },
    body: buf,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Upload failed");
  state.selectedFirmwareId = data.firmware.id;
  await refreshOverview();
}

async function fetchPreset(preset) {
  $("fetchUrlInput").value = preset.url;
  $("vaultChipInput").value = preset.chip || "";
  $("vaultOffsetInput").value = preset.offset || "0x0";
  await fetchFirmwareUrl({
    url: preset.url,
    name: preset.name,
    chipHint: preset.chip,
    offset: preset.offset,
  });
}

async function fetchFirmwareUrl(opts = null) {
  const btn = $("fetchUrlBtn");
  btn.disabled = true;
  btn.textContent = "Fetching...";
  try {
    const payload = opts || {
      url: $("fetchUrlInput").value.trim(),
      chipHint: $("vaultChipInput").value.trim(),
      offset: $("vaultOffsetInput").value.trim() || "0x0",
    };
    const data = await apiJson("/api/firmware/fetch-url", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.selectedFirmwareId = data.firmware.id;
    await refreshOverview();
  } catch (err) {
    alert(`Fetch failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "⬇ Fetch";
  }
}

// --- Cluster USB Actions ---
function getClusterOffsetOverride() {
  const val = $("clusterOffsetSelect").value;
  if (val === "auto") return null;
  if (val === "custom") return $("clusterCustomOffset").value.trim() || "0x0";
  return val;
}

async function clusterProbe() {
  if (!state.selectedDevice) return alert("Select a Cluster USB device first.");
  const box = $("clusterProbeResult");
  box.classList.remove("hidden");
  box.textContent = "Probing ESP chip...";
  try {
    const res = await apiJson("/api/devices/probe", {
      method: "POST",
      body: JSON.stringify({ nodeId: state.selectedDevice.nodeId, port: state.selectedDevice.port }),
    });
    box.textContent = `Chip: ${res.chip || "ESP"} | MAC: ${res.mac || "n/a"} | Flash: ${res.flashSize || "n/a"} | Engine: ${res.engine}`;
  } catch (err) {
    box.textContent = `Probe failed: ${err.message}`;
  }
}

async function clusterReset() {
  if (!state.selectedDevice) return alert("Select a Cluster USB device first.");
  try {
    await apiJson("/api/devices/reset", {
      method: "POST",
      body: JSON.stringify({ nodeId: state.selectedDevice.nodeId, port: state.selectedDevice.port }),
    });
    appendConsole($("clusterConsole"), `Hard reset sent to ${state.selectedDevice.nodeId}:${state.selectedDevice.port}`);
  } catch (err) {
    appendConsole($("clusterConsole"), `Reset failed: ${err.message}`);
  }
}

async function clusterErase() {
  if (!state.selectedDevice) return alert("Select a Cluster USB device first.");
  if (!confirm(`Erase entire flash on ${state.selectedDevice.nodeId}:${state.selectedDevice.port}?`)) return;
  state.activeJobId = null;
  $("clusterConsole").textContent = "Starting erase...";
  try {
    const res = await apiJson("/api/erase", {
      method: "POST",
      body: JSON.stringify({
        nodeId: state.selectedDevice.nodeId,
        port: state.selectedDevice.port,
        baud: Number($("clusterBaudSelect").value),
      }),
    });
    state.activeJobId = res.job.jobId;
    renderJobUpdate(res.job);
  } catch (err) {
    appendConsole($("clusterConsole"), `Erase failed: ${err.message}`);
  }
}

async function clusterFlash() {
  if (!state.selectedDevice) return alert("Select a Cluster USB device first.");
  const fw = getSelectedFirmware();
  if (!fw) return alert("Select or upload a firmware binary in the Vault first.");
  state.activeJobId = null;
  $("clusterProgressBar").style.width = "0%";
  $("clusterConsole").textContent = `Queueing flash of ${fw.name}...`;
  try {
    const res = await apiJson("/api/flash", {
      method: "POST",
      body: JSON.stringify({
        nodeId: state.selectedDevice.nodeId,
        port: state.selectedDevice.port,
        firmwareId: fw.id,
        offset: getClusterOffsetOverride(),
        baud: Number($("clusterBaudSelect").value),
        eraseAll: $("clusterEraseAll").checked,
      }),
    });
    state.activeJobId = res.job.jobId;
    renderJobUpdate(res.job);
  } catch (err) {
    appendConsole($("clusterConsole"), `Flash error: ${err.message}`);
  }
}

// --- Browser Web Serial (esptool-js) ---
function createBrowserTerminal() {
  const el = $("browserConsole");
  return {
    clean: () => { el.textContent = ""; },
    writeLine: (data) => appendConsole(el, data),
    write: (data) => {
      el.textContent += data;
      el.scrollTop = el.scrollHeight;
    },
  };
}

async function browserConnect() {
  if (!("serial" in navigator)) {
    return alert("Web Serial is not supported in this browser. Use Cluster USB or Chrome/Edge over HTTPS.");
  }
  try {
    if (state.browser.transport) {
      await browserDisconnect();
    }
    const port = await navigator.serial.requestPort();
    const transport = new Transport(port, false);
    const baud = Number($("browserBaudSelect").value) || 460800;
    const terminal = createBrowserTerminal();
    terminal.clean();
    const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal });
    const chip = await loader.main();
    state.browser.port = port;
    state.browser.transport = transport;
    state.browser.chipName = chip || (loader.chip && loader.chip.CHIP_NAME) || "ESP";
    $("browserPortPill").textContent = `Connected: ${state.browser.chipName}`;
    $("browserPortPill").className = "pill live";
    $("browserChipInfo").textContent = `Detected chip: ${state.browser.chipName}`;
    $("browserChipInfo").classList.remove("hidden");
    $("browserDisconnectBtn").disabled = false;
    $("browserResetBtn").disabled = false;
    $("browserEraseBtn").disabled = false;
    // Leave transport disconnected until flash/monitor reopens cleanly or keep loader ready:
    await transport.disconnect();
  } catch (err) {
    appendConsole($("browserConsole"), `Connect failed: ${err.message}`);
  }
}

async function browserDisconnect() {
  state.browser.serialRunning = false;
  if (state.browser.transport) {
    try { await state.browser.transport.disconnect(); } catch {}
  }
  state.browser.port = null;
  state.browser.transport = null;
  state.browser.chipName = "";
  $("browserPortPill").textContent = "Not connected";
  $("browserPortPill").className = "pill";
  $("browserChipInfo").classList.add("hidden");
  $("browserDisconnectBtn").disabled = true;
  $("browserResetBtn").disabled = true;
  $("browserEraseBtn").disabled = true;
}

async function getBrowserFileParts() {
  const localInput = $("browserLocalFile");
  if (localInput.files && localInput.files.length > 0) {
    const file = localInput.files[0];
    const buf = new Uint8Array(await file.arrayBuffer());
    const offStr = $("browserOffsetInput").value.trim() || "0x0";
    const addr = offStr.toLowerCase().startsWith("0x") ? parseInt(offStr, 16) : parseInt(offStr, 10);
    return {
      name: file.name,
      firmwareId: null,
      fileArray: [{ data: buf, address: addr }],
    };
  }
  const fw = getSelectedFirmware();
  if (!fw) throw new Error("Select a Vault firmware or choose a local .bin file");
  const parts = fw.parts && fw.parts.length ? fw.parts : [{ index: 0, offset: fw.defaultOffset || "0x0" }];
  const fileArray = [];
  for (let i = 0; i < parts.length; i += 1) {
    const r = await fetch(apiUrl(`/api/firmware/${encodeURIComponent(fw.id)}/download?part=${i}`));
    if (!r.ok) throw new Error(`Failed downloading firmware part ${i}`);
    const u8 = new Uint8Array(await r.arrayBuffer());
    const offStr = i === 0 && parts.length === 1 ? ($("browserOffsetInput").value.trim() || parts[i].offset) : parts[i].offset;
    const addr = offStr.toLowerCase().startsWith("0x") ? parseInt(offStr, 16) : parseInt(offStr, 10);
    fileArray.push({ data: u8, address: addr });
  }
  return { name: fw.name, firmwareId: fw.id, fileArray };
}

async function browserFlash() {
  if (!("serial" in navigator)) return alert("Web Serial unavailable in this browser.");
  if (state.browser.busy) return;
  state.browser.busy = true;
  const startedMs = Date.now();
  try {
    if (!state.browser.port) {
      state.browser.port = await navigator.serial.requestPort();
    }
    const { name, firmwareId, fileArray } = await getBrowserFileParts();
    const transport = new Transport(state.browser.port, false);
    state.browser.transport = transport;
    const baud = Number($("browserBaudSelect").value) || 460800;
    const terminal = createBrowserTerminal();
    terminal.clean();
    $("browserStatus").textContent = `Connecting & syncing (${baud} baud)...`;
    $("browserProgressBar").style.width = "0%";

    const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal });
    const chip = await loader.main();
    state.browser.chipName = chip || "ESP";
    $("browserPortPill").textContent = `Flashing: ${state.browser.chipName}`;
    $("browserPortPill").className = "pill warn";

    const totalAll = fileArray.reduce((s, p) => s + p.data.length, 0);
    let completedBefore = 0;

    await loader.writeFlash({
      fileArray,
      flashSize: "detect",
      flashMode: "keep",
      flashFreq: "keep",
      eraseAll: $("browserEraseAll").checked,
      compress: true,
      reportProgress: (fileIndex, written, total) => {
        let base = 0;
        for (let i = 0; i < fileIndex; i += 1) base += fileArray[i].data.length;
        completedBefore = base;
        const pct = Math.min(100, Math.round(((completedBefore + written) / Math.max(1, totalAll)) * 100));
        $("browserProgressBar").style.width = `${pct}%`;
        $("browserPct").textContent = `${pct}%`;
        $("browserStatus").textContent = `Writing part ${fileIndex + 1}/${fileArray.length} (${written}/${total} bytes)`;
      },
    });

    await loader.after("hard_reset");
    await transport.disconnect();
    $("browserProgressBar").style.width = "100%";
    $("browserPct").textContent = "100%";
    $("browserStatus").textContent = `Done! Flashed ${name} to ${state.browser.chipName}`;
    $("browserPortPill").textContent = `Ready: ${state.browser.chipName}`;
    $("browserPortPill").className = "pill live";

    await apiJson("/api/history", {
      method: "POST",
      body: JSON.stringify({
        mode: "browser-usb",
        nodeId: "client-browser",
        port: "WebSerial",
        chip: state.browser.chipName,
        firmwareName: name,
        firmwareId,
        baud,
        ok: true,
        durationMs: Date.now() - startedMs,
      }),
    }).catch(() => {});
  } catch (err) {
    $("browserStatus").textContent = `Error: ${err.message}`;
    appendConsole($("browserConsole"), `ERROR: ${err.message}`);
    try { if (state.browser.transport) await state.browser.transport.disconnect(); } catch {}
  } finally {
    state.browser.busy = false;
  }
}

async function browserErase() {
  if (!state.browser.port) return alert("Connect a Browser USB device first.");
  if (!confirm("Erase entire flash on connected USB ESP?")) return;
  try {
    const transport = new Transport(state.browser.port, false);
    const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200, terminal: createBrowserTerminal() });
    await loader.main();
    await loader.eraseFlash();
    await loader.after("hard_reset");
    await transport.disconnect();
    $("browserStatus").textContent = "Flash erased successfully";
  } catch (err) {
    appendConsole($("browserConsole"), `Erase error: ${err.message}`);
  }
}

async function browserReset() {
  if (!state.browser.port) return;
  try {
    const transport = new Transport(state.browser.port, false);
    await transport.connect(115200);
    await transport.setDTR(false);
    await transport.setRTS(true);
    await new Promise((r) => setTimeout(r, 100));
    await transport.setRTS(false);
    await transport.disconnect();
    appendConsole($("browserConsole"), "Hardware reset triggered.");
  } catch (err) {
    appendConsole($("browserConsole"), `Reset error: ${err.message}`);
  }
}

// --- Wi-Fi OTA ---
async function otaFlash() {
  const host = $("otaHostInput").value.trim();
  const fw = getSelectedFirmware();
  if (!host) return alert("Enter target ESP IP or hostname");
  if (!fw) return alert("Select a firmware from the Vault first");
  const btn = $("otaFlashBtn");
  btn.disabled = true;
  $("otaConsole").textContent = `Uploading ${fw.name} (${formatBytes(fw.size)}) to ${host} via ${$("otaProtocolSelect").value}...`;
  try {
    const res = await apiJson("/api/ota/flash", {
      method: "POST",
      body: JSON.stringify({
        host,
        protocol: $("otaProtocolSelect").value,
        path: $("otaPathInput").value.trim(),
        username: $("otaUserInput").value.trim(),
        password: $("otaPassInput").value,
        firmwareId: fw.id,
      }),
    });
    $("otaConsole").textContent = `OTA Success (${res.status}) in ${res.durationMs} ms!\nTarget: ${res.targetUrl}\n${res.responseSnippet || ""}`;
  } catch (err) {
    $("otaConsole").textContent = `OTA Failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// --- Unified Live Serial Monitor ---
async function startSerial() {
  const baud = Number($("serialBaudSelect").value) || 115200;
  if (state.tab === "browser" && state.browser.port && "serial" in navigator) {
    const transport = new Transport(state.browser.port, false);
    state.browser.transport = transport;
    state.browser.serialRunning = true;
    await transport.connect(baud);
    $("serialStatePill").textContent = `Web Serial @ ${baud}`;
    $("serialStatePill").className = "pill live";
    $("serialStartBtn").disabled = true;
    $("serialStopBtn").disabled = false;
    const dec = new TextDecoder();
    transport.rawRead(
      (chunk) => appendConsole($("serialConsole"), dec.decode(chunk)),
      () => !state.browser.serialRunning
    ).finally(() => {
      $("serialStatePill").textContent = "Disconnected";
      $("serialStatePill").className = "pill";
      $("serialStartBtn").disabled = false;
      $("serialStopBtn").disabled = true;
    });
    return;
  }

  if (!state.selectedDevice) {
    return alert("Select a Cluster USB device (or connect Browser USB) first.");
  }
  const res = await apiJson("/api/serial/start", {
    method: "POST",
    body: JSON.stringify({
      nodeId: state.selectedDevice.nodeId,
      port: state.selectedDevice.port,
      baud,
    }),
  });
  state.activeSerialSessionId = res.session.sessionId;
  $("serialStatePill").textContent = `${state.selectedDevice.nodeId}:${state.selectedDevice.port} @ ${baud}`;
  $("serialStatePill").className = "pill live";
  $("serialStartBtn").disabled = true;
  $("serialStopBtn").disabled = false;
}

async function stopSerial() {
  if (state.browser.serialRunning) {
    state.browser.serialRunning = false;
    try { await state.browser.transport.disconnect(); } catch {}
    return;
  }
  if (state.activeSerialSessionId) {
    await apiJson("/api/serial/stop", {
      method: "POST",
      body: JSON.stringify({ sessionId: state.activeSerialSessionId }),
    }).catch(() => {});
    state.activeSerialSessionId = null;
  }
  $("serialStatePill").textContent = "Disconnected";
  $("serialStatePill").className = "pill";
  $("serialStartBtn").disabled = false;
  $("serialStopBtn").disabled = true;
}

async function sendSerialTx() {
  const txt = $("serialTxInput").value;
  if (!txt) return;
  const ending = $("serialLineEnding").value === "\\r\\n" ? "\r\n" : $("serialLineEnding").value === "\\n" ? "\n" : "";
  const payload = txt + ending;
  $("serialTxInput").value = "";

  if (state.browser.serialRunning && state.browser.transport) {
    await state.browser.transport.write(new TextEncoder().encode(payload));
    return;
  }
  if (state.activeSerialSessionId) {
    await apiJson("/api/serial/send", {
      method: "POST",
      body: JSON.stringify({ sessionId: state.activeSerialSessionId, data: payload }),
    });
  }
}

function attachSse() {
  const es = new EventSource(apiUrl("/api/events"));
  es.addEventListener("overview", (e) => {
    try {
      state.overview = JSON.parse(e.data);
      updateTopPills();
      renderNodesAndDevices();
      renderVault();
      renderHistory();
    } catch {}
  });
  es.addEventListener("scan", (e) => {
    try {
      if (state.overview) state.overview.scan = JSON.parse(e.data);
      renderNodesAndDevices();
    } catch {}
  });
  es.addEventListener("job", (e) => {
    try { renderJobUpdate(JSON.parse(e.data)); } catch {}
  });
  es.addEventListener("serial-data", (e) => {
    try {
      const d = JSON.parse(e.data);
      if (d.sessionId === state.activeSerialSessionId) {
        const el = $("serialConsole");
        el.textContent += d.text;
        el.scrollTop = el.scrollHeight;
      }
    } catch {}
  });
  es.addEventListener("serial-status", (e) => {
    try {
      const s = JSON.parse(e.data);
      if (s.sessionId === state.activeSerialSessionId && s.status !== "running") {
        state.activeSerialSessionId = null;
        $("serialStatePill").textContent = "Disconnected";
        $("serialStatePill").className = "pill";
        $("serialStartBtn").disabled = false;
        $("serialStopBtn").disabled = true;
      }
    } catch {}
  });
}

function wireUi() {
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.onclick = () => setTab(btn.dataset.tab);
  }
  $("iosGoClusterBtn").onclick = () => setTab("cluster");
  $("iosGoOtaBtn").onclick = () => setTab("ota");

  $("scanFleetBtn").onclick = scanFleet;
  $("clusterOffsetSelect").onchange = () => {
    $("clusterCustomOffsetWrap").classList.toggle("hidden", $("clusterOffsetSelect").value !== "custom");
  };
  $("clusterProbeBtn").onclick = clusterProbe;
  $("clusterResetBtn").onclick = clusterReset;
  $("clusterEraseBtn").onclick = clusterErase;
  $("clusterFlashBtn").onclick = clusterFlash;

  $("browserConnectBtn").onclick = browserConnect;
  $("browserDisconnectBtn").onclick = browserDisconnect;
  $("browserResetBtn").onclick = browserReset;
  $("browserEraseBtn").onclick = browserErase;
  $("browserFlashBtn").onclick = browserFlash;

  $("otaFlashBtn").onclick = otaFlash;

  $("serialStartBtn").onclick = startSerial;
  $("serialStopBtn").onclick = stopSerial;
  $("serialClearBtn").onclick = () => { $("serialConsole").textContent = ""; };
  $("serialSendBtn").onclick = sendSerialTx;
  $("serialTxInput").onkeydown = (e) => { if (e.key === "Enter") sendSerialTx(); };

  const dz = $("dropzone");
  const fi = $("vaultFileInput");
  dz.onclick = () => fi.click();
  fi.onchange = async () => {
    if (fi.files && fi.files[0]) {
      try { await uploadFirmwareFile(fi.files[0]); } catch (err) { alert(err.message); }
      fi.value = "";
    }
  };
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("drag"); };
  dz.ondragleave = () => dz.classList.remove("drag");
  dz.ondrop = async (e) => {
    e.preventDefault();
    dz.classList.remove("drag");
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) {
      try { await uploadFirmwareFile(file); } catch (err) { alert(err.message); }
    }
  };

  $("fetchUrlBtn").onclick = () => fetchFirmwareUrl();
}

wireUi();
refreshOverview().then(() => attachSse());
