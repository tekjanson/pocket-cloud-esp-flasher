"use strict";

const ESP_USB_BRIDGES = new Map([
  ["303a:1001", { label: "Espressif USB-Serial/JTAG", espLikelihood: "high", chipFamily: "ESP32-C3/S3/C6/H2" }],
  ["303a:0002", { label: "Espressif ESP32-S2 USB", espLikelihood: "high", chipFamily: "ESP32-S2" }],
  ["303a:0009", { label: "Espressif ESP32-S3 USB", espLikelihood: "high", chipFamily: "ESP32-S3" }],
  ["10c4:ea60", { label: "Silicon Labs CP210x UART", espLikelihood: "high", chipFamily: "ESP8266/ESP32" }],
  ["10c4:ea70", { label: "Silicon Labs CP2105 Dual UART", espLikelihood: "medium", chipFamily: "ESP" }],
  ["10c4:ea71", { label: "Silicon Labs CP2108 Quad UART", espLikelihood: "medium", chipFamily: "ESP" }],
  ["1a86:7523", { label: "WCH CH340/CH341 Serial", espLikelihood: "high", chipFamily: "ESP8266/ESP32" }],
  ["1a86:55d4", { label: "WCH CH9102F USB-Serial", espLikelihood: "high", chipFamily: "ESP32" }],
  ["1a86:55d3", { label: "WCH CH343 USB-Serial", espLikelihood: "high", chipFamily: "ESP32" }],
  ["1a86:5523", { label: "WCH CH341 USB-Serial", espLikelihood: "medium", chipFamily: "ESP" }],
  ["0403:6001", { label: "FTDI FT232R UART", espLikelihood: "medium", chipFamily: "ESP" }],
  ["0403:6010", { label: "FTDI FT2232H Dual UART", espLikelihood: "medium", chipFamily: "ESP" }],
  ["0403:6014", { label: "FTDI FT232H Single UART", espLikelihood: "medium", chipFamily: "ESP" }],
  ["0403:6015", { label: "FTDI FT-X Series UART", espLikelihood: "medium", chipFamily: "ESP" }],
]);

const PROTECTED_PATTERNS = [
  { re: /sonoff|itead|zbdongle|zigbee|conbee|skyconnect|cc2652|efr32|ember|slzb/i, reason: "Zigbee / Smart-Home Coordinator Radio" },
  { re: /samsung|android|pixel|xiaomi|oneplus|qualcomm|motorola|mediatek|huawei|apple/i, reason: "Mobile Phone / ADB Modem Interface" },
];

const PROTECTED_VIDS = new Set([
  "04e8", // Samsung
  "18d1", // Google Android
  "2717", // Xiaomi
  "2a70", // OnePlus
  "05ac", // Apple
  "05c6", // Qualcomm
  "0451", // TI CC2531/CC2652 Zigbee sticks (when matched or non-ESP)
]);

function normalizeHex4(val) {
  return String(val || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "")
    .padStart(4, "0")
    .slice(-4);
}

function classifyUsbDevice(raw = {}) {
  const port = String(raw.port || "").trim();
  const vid = raw.vendorId ? normalizeHex4(raw.vendorId) : "";
  const pid = raw.productId ? normalizeHex4(raw.productId) : "";
  const vidPid = vid && pid ? `${vid}:${pid}` : "";
  const byId = Array.isArray(raw.byId) ? raw.byId.slice() : [];
  const searchable = [
    port,
    raw.manufacturer || "",
    raw.product || "",
    raw.serial || "",
    byId.join(" "),
  ]
    .join(" ")
    .trim();

  let protectedDevice = Boolean(raw.protected);
  let protectionReason = raw.protectionReason || "";

  if (!protectedDevice) {
    for (const rule of PROTECTED_PATTERNS) {
      if (rule.re.test(searchable)) {
        protectedDevice = true;
        protectionReason = rule.reason;
        break;
      }
    }
  }

  if (!protectedDevice && vid && PROTECTED_VIDS.has(vid)) {
    protectedDevice = true;
    protectionReason = vid === "0451" ? "TI Zigbee / Debugger Stick" : "Phone / Host Modem Device";
  }

  const known = ESP_USB_BRIDGES.get(vidPid) || (vid === "303a" ? { label: "Espressif Native USB", espLikelihood: "high", chipFamily: "ESP32" } : null);

  let usbChipLabel = known ? known.label : raw.product || raw.manufacturer || "USB Serial Device";
  let espLikelihood = known ? known.espLikelihood : "low";
  let chipFamilyHint = known ? known.chipFamily : "";

  if (!known && /espressif|esp32|esp8266|cp210|ch340|ch9102|ftdi/i.test(searchable)) {
    espLikelihood = "medium";
  }
  if (protectedDevice) {
    espLikelihood = "protected";
  }

  const displayName = raw.product
    ? raw.product
    : byId[0]
      ? byId[0].replace(/^usb-/, "").replace(/-if\d+.*$/, "").replace(/_/g, " ")
      : usbChipLabel;

  return {
    port,
    name: raw.name || port.split("/").pop() || port,
    byId,
    vendorId: vid ? `0x${vid}` : "",
    productId: pid ? `0x${pid}` : "",
    vidPid,
    manufacturer: raw.manufacturer || "",
    product: raw.product || "",
    serial: raw.serial || "",
    displayName,
    usbChipLabel,
    chipFamilyHint,
    espLikelihood,
    protected: protectedDevice,
    protectionReason: protectionReason || null,
    writable: raw.writable !== false,
    flashable: raw.flashable !== undefined ? Boolean(raw.flashable) : !protectedDevice,
    androidOtg: Boolean(raw.androidOtg),
  };
}

module.exports = {
  classifyUsbDevice,
  ESP_USB_BRIDGES,
};
