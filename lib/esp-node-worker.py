#!/usr/bin/env python3
"""
Pocket Cloud ESP Flasher Node Worker (Python 3.7+ compatible, zero external deps required).
Provides read-only USB serial scanning, chip detection, flashing, erasing, hardware reset,
and raw serial monitoring via either installed esptool or a built-in pure-Python SLIP ROM client.
"""

import argparse
import fcntl
import glob
import json
import os
import platform
import re
import select
import shutil
import struct
import subprocess
import sys
import termios
import time
import zlib

# --- SLIP & ESP ROM Bootloader Constants ---
SLIP_END = 0xC0
SLIP_ESC = 0xDB
SLIP_ESC_END = 0xDC
SLIP_ESC_ESC = 0xDD

ESP_FLASH_BEGIN = 0x02
ESP_FLASH_DATA = 0x03
ESP_FLASH_END = 0x04
ESP_SYNC = 0x08
ESP_WRITE_REG = 0x09
ESP_READ_REG = 0x0A
ESP_SPI_SET_PARAMS = 0x0B
ESP_SPI_ATTACH = 0x0D
ESP_CHANGE_BAUDRATE = 0x0F
ESP_FLASH_DEFL_BEGIN = 0x10
ESP_FLASH_DEFL_DATA = 0x11
ESP_FLASH_DEFL_END = 0x12
ESP_ERASE_FLASH = 0xD0  # Stub-only on some targets; ROM erase handled via flash_begin or stub

ESP_CHECKSUM_MAGIC = 0xEF
CHIP_DETECT_MAGIC_REG_ADDR = 0x40001000

CHIP_MAGIC_TABLE = {
    0xFFF0C101: "ESP8266",
    0x00F01D83: "ESP32",
    0x000007C6: "ESP32-S2",
    0x09: "ESP32-S3",
    0xEB004136: "ESP32-S3(beta2)",
    0x6921506F: "ESP32-C3",
    0x1B31506F: "ESP32-C3(rev3)",
    0x2CE0806F: "ESP32-C6",
    0x2421606F: "ESP32-C6(beta)",
    0xD7B73E80: "ESP32-H2",
    0x6F51306F: "ESP32-C2",
    0x1101406F: "ESP32-P4",
}

TIOCMGET = getattr(termios, "TIOCMGET", 0x5415)
TIOCMSET = getattr(termios, "TIOCMSET", 0x5418)
TIOCM_DTR = getattr(termios, "TIOCM_DTR", 0x002)
TIOCM_RTS = getattr(termios, "TIOCM_RTS", 0x004)

BAUD_CONSTANTS = {
    9600: getattr(termios, "B9600", 9600),
    19200: getattr(termios, "B19200", 19200),
    38400: getattr(termios, "B38400", 38400),
    57600: getattr(termios, "B57600", 57600),
    115200: getattr(termios, "B115200", 115200),
    230400: getattr(termios, "B230400", 230400),
    460800: getattr(termios, "B460800", 460800),
    921600: getattr(termios, "B921600", 921600),
}


def emit_event(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def slip_encode(payload):
    out = bytearray([SLIP_END])
    for b in payload:
        if b == SLIP_END:
            out.append(SLIP_ESC)
            out.append(SLIP_ESC_END)
        elif b == SLIP_ESC:
            out.append(SLIP_ESC)
            out.append(SLIP_ESC_ESC)
        else:
            out.append(b)
    out.append(SLIP_END)
    return bytes(out)


def slip_decode_packets(buf):
    packets = []
    cur = bytearray()
    in_pkt = False
    esc = False
    consumed = 0
    for idx, b in enumerate(buf):
        if b == SLIP_END:
            if in_pkt and len(cur) > 0:
                packets.append(bytes(cur))
                cur = bytearray()
                consumed = idx + 1
            in_pkt = True
            esc = False
        elif in_pkt:
            if esc:
                if b == SLIP_ESC_END:
                    cur.append(SLIP_END)
                elif b == SLIP_ESC_ESC:
                    cur.append(SLIP_ESC)
                else:
                    cur.append(b)
                esc = False
            elif b == SLIP_ESC:
                esc = True
            else:
                cur.append(b)
    return packets, buf[consumed:] if packets else buf


def esp_checksum(data):
    chk = ESP_CHECKSUM_MAGIC
    for b in data:
        chk ^= b
    return chk & 0xFF


def chip_name_from_magic(magic):
    if magic in CHIP_MAGIC_TABLE:
        return CHIP_MAGIC_TABLE[magic]
    return "ESP (magic 0x%08x)" % (magic & 0xFFFFFFFF)


def read_sysfs_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except Exception:
        return ""


def find_usb_attrs_linux(tty_name):
    base = "/sys/class/tty/%s/device" % tty_name
    if not os.path.exists(base):
        return {}
    cur = os.path.realpath(base)
    for _ in range(8):
        vid = read_sysfs_text(os.path.join(cur, "idVendor"))
        pid = read_sysfs_text(os.path.join(cur, "idProduct"))
        if vid and pid:
            return {
                "vendorId": vid.lower(),
                "productId": pid.lower(),
                "manufacturer": read_sysfs_text(os.path.join(cur, "manufacturer")),
                "product": read_sysfs_text(os.path.join(cur, "product")),
                "serial": read_sysfs_text(os.path.join(cur, "serial")),
            }
        parent = os.path.dirname(cur)
        if not parent or parent == cur:
            break
        cur = parent
    return {}


def detect_esptool():
    candidates = []
    home = os.path.expanduser("~")
    venv_py = os.path.join(home, ".cluster", "esp-flasher", "venv", "bin", "python3")
    venv_esptool = os.path.join(home, ".cluster", "esp-flasher", "venv", "bin", "esptool")
    venv_esptool_py = os.path.join(home, ".cluster", "esp-flasher", "venv", "bin", "esptool.py")
    if os.path.isfile(venv_esptool) and os.access(venv_esptool, os.X_OK):
        candidates.append([venv_esptool])
    if os.path.isfile(venv_py) and os.access(venv_py, os.X_OK):
        candidates.append([venv_py, "-m", "esptool"])
    if os.path.isfile(venv_esptool_py) and os.access(venv_esptool_py, os.X_OK):
        candidates.append([venv_esptool_py])
    candidates.append([sys.executable, "-m", "esptool"])
    for bin_name in ("esptool", "esptool.py"):
        found = shutil.which(bin_name)
        if found:
            candidates.append([found])

    seen = set()
    for cmd in candidates:
        key = tuple(cmd)
        if key in seen:
            continue
        seen.add(key)
        try:
            proc = subprocess.run(
                cmd + ["version"],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=5,
                universal_newlines=True,
            )
            if proc.returncode == 0 and proc.stdout:
                lines = [l.strip() for l in proc.stdout.strip().splitlines() if l.strip() and not l.strip().upper().startswith("WARNING:")]
                ver_line = lines[0] if lines else proc.stdout.strip().splitlines()[0].strip()
                return {"available": True, "command": cmd, "version": ver_line}
        except Exception:
            continue
    return {"available": False, "command": None, "version": None}


def scan_ports():
    """Read-only scan of serial ports. NEVER opens any serial device."""
    sysname = platform.system().lower()
    ports_map = {}

    if sysname == "darwin":
        patterns = [
            "/dev/cu.usb*",
            "/dev/cu.SLAB*",
            "/dev/cu.wch*",
            "/dev/cu.usbmodem*",
        ]
        paths = []
        for pat in patterns:
            paths.extend(sorted(glob.glob(pat)))
        for p in sorted(set(paths)):
            if not os.path.exists(p):
                continue
            ports_map[p] = {
                "port": p,
                "name": os.path.basename(p),
                "byId": [],
                "vendorId": "",
                "productId": "",
                "manufacturer": "",
                "product": "",
                "serial": "",
                "writable": bool(os.access(p, os.R_OK | os.W_OK)),
            }
    else:
        by_id_map = {}
        for link in sorted(glob.glob("/dev/serial/by-id/*")):
            try:
                target = os.path.realpath(link)
                by_id_map.setdefault(target, []).append(os.path.basename(link))
            except Exception:
                continue

        paths = sorted(set(glob.glob("/dev/ttyUSB*") + glob.glob("/dev/ttyACM*")))
        for p in paths:
            if not os.path.exists(p):
                continue
            real = os.path.realpath(p)
            name = os.path.basename(p)
            attrs = find_usb_attrs_linux(name)
            ports_map[p] = {
                "port": p,
                "name": name,
                "byId": by_id_map.get(real, []),
                "vendorId": attrs.get("vendorId", ""),
                "productId": attrs.get("productId", ""),
                "manufacturer": attrs.get("manufacturer", ""),
                "product": attrs.get("product", ""),
                "serial": attrs.get("serial", ""),
                "writable": bool(os.access(p, os.R_OK | os.W_OK)),
            }

    return {
        "ok": True,
        "platform": sysname,
        "pythonVersion": platform.python_version(),
        "esptool": detect_esptool(),
        "ports": list(ports_map.values()),
    }


class RawSerialPort:
    """Zero-dependency POSIX serial wrapper using termios/fcntl/select."""

    def __init__(self, port_path, baud=115200):
        self.port_path = port_path
        self.baud = int(baud)
        self.fd = None

    def open(self):
        flags = os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK
        self.fd = os.open(self.port_path, flags)
        self.configure(self.baud)
        self.flush()

    def close(self):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except Exception:
                pass
            self.fd = None

    def configure(self, baud):
        self.baud = int(baud)
        attrs = termios.tcgetattr(self.fd)
        # cfmakeraw equivalent
        attrs[0] &= ~(
            termios.IGNBRK
            | termios.BRKINT
            | termios.PARMRK
            | termios.ISTRIP
            | termios.INLCR
            | termios.IGNCR
            | termios.ICRNL
            | termios.IXON
        )
        attrs[1] &= ~termios.OPOST
        attrs[2] &= ~(termios.CSIZE | termios.PARENB | termios.CSTOPB | getattr(termios, "CRTSCTS", 0))
        attrs[2] |= termios.CS8 | termios.CREAD | termios.CLOCAL
        attrs[3] &= ~(termios.ECHO | termios.ECHONL | termios.ICANON | termios.ISIG | termios.IEXTEN)
        attrs[6][termios.VMIN] = 0
        attrs[6][termios.VTIME] = 0

        bconst = BAUD_CONSTANTS.get(self.baud, termios.B115200)
        if hasattr(termios, "cfsetspeed"):
            termios.cfsetspeed(attrs, bconst)
        else:
            attrs[4] = bconst
            attrs[5] = bconst
        termios.tcsetattr(self.fd, termios.TCSANOW, attrs)

    def flush(self):
        if self.fd is not None:
            termios.tcflush(self.fd, termios.TCIOFLUSH)

    def set_dtr_rts(self, dtr=None, rts=None):
        buf = bytearray(struct.pack("I", 0))
        fcntl.ioctl(self.fd, TIOCMGET, buf, True)
        status = struct.unpack("I", buf)[0]
        if dtr is True:
            status |= TIOCM_DTR
        elif dtr is False:
            status &= ~TIOCM_DTR
        if rts is True:
            status |= TIOCM_RTS
        elif rts is False:
            status &= ~TIOCM_RTS
        fcntl.ioctl(self.fd, TIOCMSET, struct.pack("I", status))

    def write(self, data):
        view = memoryview(data)
        total = 0
        while total < len(view):
            _, w, _ = select.select([], [self.fd], [], 2.0)
            if not w:
                raise TimeoutError("Serial write timeout")
            n = os.write(self.fd, view[total:])
            total += n

    def read_available(self, timeout=0.05):
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return b""
        try:
            return os.read(self.fd, 4096)
        except BlockingIOError:
            return b""

    def enter_bootloader(self):
        # Classic ESP8266/ESP32 auto-reset DTR/RTS sequence
        # In POSIX TIOCM: True = asserted (LOW on active-low USB-UART pins)
        self.set_dtr_rts(dtr=False, rts=True)   # IO0=HIGH, EN=LOW (reset)
        time.sleep(0.1)
        self.set_dtr_rts(dtr=True, rts=False)   # IO0=LOW, EN=HIGH (boot into ROM)
        time.sleep(0.06)
        self.set_dtr_rts(dtr=False, rts=False)  # release
        self.flush()

    def hard_reset(self):
        self.set_dtr_rts(dtr=False, rts=True)   # EN=LOW
        time.sleep(0.1)
        self.set_dtr_rts(dtr=False, rts=False)  # EN=HIGH


class PureSlipBootloader:
    """Zero-dependency pure-Python ROM bootloader client for fallback detection & flashing."""

    def __init__(self, ser):
        self.ser = ser
        self.rx_buf = bytearray()

    def send_command(self, op, data=b"", chk=0, timeout=1.0):
        pkt = struct.pack("<BBHI", 0x00, op, len(data), chk) + data
        self.ser.write(slip_encode(pkt))
        deadline = time.time() + timeout
        while time.time() < deadline:
            chunk = self.ser.read_available(0.05)
            if chunk:
                self.rx_buf.extend(chunk)
            packets, rem = slip_decode_packets(self.rx_buf)
            self.rx_buf = bytearray(rem)
            for p in packets:
                if len(p) >= 8 and p[0] == 0x01 and p[1] == op:
                    val = struct.unpack("<I", p[4:8])[0]
                    body = p[8:]
                    return val, body
        raise TimeoutError("ROM command 0x%02x timed out" % op)

    def sync(self, attempts=6):
        sync_payload = b"\x07\x07\x12\x20" + (b"\x55" * 32)
        for idx in range(attempts):
            if idx % 2 == 0:
                self.ser.enter_bootloader()
            self.rx_buf = bytearray()
            try:
                self.send_command(ESP_SYNC, sync_payload, timeout=0.4)
                # Drain extra sync replies
                time.sleep(0.05)
                self.ser.flush()
                self.rx_buf = bytearray()
                return True
            except Exception:
                continue
        raise RuntimeError("Failed to sync with ESP ROM bootloader (hold BOOT/IO0 button if needed)")

    def read_reg(self, addr):
        val, _ = self.send_command(ESP_READ_REG, struct.pack("<I", addr), timeout=1.0)
        return val

    def detect_chip(self):
        magic = self.read_reg(CHIP_DETECT_MAGIC_REG_ADDR)
        chip = chip_name_from_magic(magic)
        mac = ""
        try:
            if chip == "ESP32":
                w1 = self.read_reg(0x3FF5A004)
                w2 = self.read_reg(0x3FF5A008)
                mac_bytes = [
                    (w2 >> 8) & 0xFF, w2 & 0xFF,
                    (w1 >> 24) & 0xFF, (w1 >> 16) & 0xFF, (w1 >> 8) & 0xFF, w1 & 0xFF,
                ]
                mac = ":".join("%02x" % b for b in mac_bytes)
            elif chip == "ESP8266":
                m0 = self.read_reg(0x3FF00050)
                m1 = self.read_reg(0x3FF00054)
                mac_bytes = [
                    (m1 >> 8) & 0xFF, m1 & 0xFF,
                    (m0 >> 24) & 0xFF, (m0 >> 16) & 0xFF, (m0 >> 8) & 0xFF, m0 & 0xFF,
                ]
                mac = ":".join("%02x" % b for b in mac_bytes)
        except Exception:
            pass
        return {"chip": chip, "magic": "0x%08x" % magic, "mac": mac}

    def spi_attach(self):
        self.send_command(ESP_SPI_ATTACH, struct.pack("<II", 0, 0), timeout=2.0)

    def flash_defl_image(self, offset, data, progress_cb=None):
        block_size = 0x400  # 1 KB ROM-safe compressed block
        comp = zlib.compress(data, 9)
        num_blocks = (len(comp) + block_size - 1) // block_size
        erase_size = len(data)
        self.send_command(
            ESP_FLASH_DEFL_BEGIN,
            struct.pack("<IIII", erase_size, num_blocks, block_size, offset),
            timeout=15.0,
        )
        for seq in range(num_blocks):
            chunk = comp[seq * block_size : (seq + 1) * block_size]
            if len(chunk) < block_size:
                chunk = chunk + (b"\xff" * (block_size - len(chunk)))
            pkt = struct.pack("<IIII", len(chunk), seq, 0, 0) + chunk
            chk = esp_checksum(chunk)
            self.send_command(ESP_FLASH_DEFL_DATA, pkt, chk=chk, timeout=5.0)
            if progress_cb:
                written = min(len(comp), (seq + 1) * block_size)
                progress_cb(written, len(comp))
        self.send_command(ESP_FLASH_DEFL_END, struct.pack("<I", 1), timeout=3.0)


def parse_offset(val):
    s = str(val).strip().lower()
    if s.startswith("0x"):
        return int(s, 16)
    return int(s, 10)


def cmd_chip_info(args):
    esptool = detect_esptool()
    if esptool["available"]:
        cmd = esptool["command"] + ["--port", args.port, "--baud", str(args.baud), "flash_id"]
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=25,
            universal_newlines=True,
        )
        out = proc.stdout or ""
        chip_m = re.search(r"Detecting chip type\.\.\.\s*(.+)", out) or re.search(r"Chip is\s+([^\r\n,]+)", out)
        mac_m = re.search(r"MAC:\s*([0-9a-fA-F:]{17})", out)
        flash_m = re.search(r"Detected flash size:\s*([^\r\n]+)", out)
        crystal_m = re.search(r"Crystal is\s+([^\r\n]+)", out)
        if proc.returncode == 0:
            print(json.dumps({
                "ok": True,
                "engine": "esptool",
                "port": args.port,
                "chip": chip_m.group(1).strip() if chip_m else "ESP",
                "mac": mac_m.group(1).strip() if mac_m else "",
                "flashSize": flash_m.group(1).strip() if flash_m else "",
                "crystal": crystal_m.group(1).strip() if crystal_m else "",
                "raw": out,
            }))
            return 0
        # If esptool failed because of permissions or timeout, surface cleanly
        print(json.dumps({
            "ok": False,
            "engine": "esptool",
            "port": args.port,
            "error": out.strip() or ("esptool exited with %d" % proc.returncode),
        }))
        return 1

    ser = RawSerialPort(args.port, 115200)
    try:
        ser.open()
        rom = PureSlipBootloader(ser)
        rom.sync()
        info = rom.detect_chip()
        ser.hard_reset()
        print(json.dumps({
            "ok": True,
            "engine": "pure-python-rom",
            "port": args.port,
            "chip": info["chip"],
            "magic": info["magic"],
            "mac": info["mac"],
            "flashSize": "unknown (install esptool for SPI flash_id)",
        }))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "engine": "pure-python-rom", "port": args.port, "error": str(exc)}))
        return 1
    finally:
        ser.close()


def cmd_flash(args):
    parts = []
    for spec in args.part:
        if "=" not in spec:
            emit_event({"type": "done", "ok": False, "error": "Invalid --part spec: %s" % spec})
            return 1
        off_s, fpath = spec.split("=", 1)
        off_int = parse_offset(off_s)
        if not os.path.isfile(fpath):
            emit_event({"type": "done", "ok": False, "error": "Firmware file missing: %s" % fpath})
            return 1
        parts.append((off_int, fpath))

    esptool = detect_esptool()
    if esptool["available"]:
        cmd = list(esptool["command"]) + [
            "--port", args.port,
            "--baud", str(args.baud),
            "--after", args.after or "hard_reset",
            "write_flash",
            "--compress",
            "--flash_mode", args.flash_mode or "keep",
            "--flash_freq", args.flash_freq or "keep",
            "--flash_size", args.flash_size or "detect",
        ]
        if args.erase_all:
            cmd.append("--erase-all")
        for off_int, fpath in parts:
            cmd.extend(["0x%x" % off_int, fpath])

        emit_event({"type": "log", "line": "Running: %s" % " ".join(cmd)})
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=1,
            universal_newlines=True,
        )
        detected_chip = ""
        last_pct = -1
        for raw_line in iter(proc.stdout.readline, ""):
            line = raw_line.rstrip("\r\n")
            if not line:
                continue
            emit_event({"type": "log", "line": line})
            cm = re.search(r"Chip is\s+([^\r\n,]+)", line) or re.search(r"Detecting chip type\.\.\.\s*(.+)", line)
            if cm:
                detected_chip = cm.group(1).strip()
            pm = re.search(r"\((\d+)\s*%\)", line)
            if pm:
                pct = int(pm.group(1))
                if pct != last_pct:
                    last_pct = pct
                    emit_event({"type": "progress", "pct": pct})
        rc = proc.wait()
        if rc == 0:
            emit_event({"type": "progress", "pct": 100})
            emit_event({"type": "done", "ok": True, "engine": "esptool", "chip": detected_chip or "ESP"})
            return 0
        emit_event({"type": "done", "ok": False, "engine": "esptool", "error": "esptool failed with exit code %d" % rc})
        return 1

    # Zero-dependency pure-Python ROM fallback
    emit_event({"type": "log", "line": "esptool not installed; using built-in pure-Python ROM flasher (115200 baud)"})
    ser = RawSerialPort(args.port, 115200)
    try:
        ser.open()
        rom = PureSlipBootloader(ser)
        emit_event({"type": "log", "line": "Syncing with ROM bootloader..."})
        rom.sync()
        info = rom.detect_chip()
        emit_event({"type": "log", "line": "Detected chip: %s (%s)" % (info["chip"], info["magic"])})
        if info["chip"] != "ESP8266":
            rom.spi_attach()
        total_bytes = sum(os.path.getsize(p[1]) for p in parts)
        done_bytes = 0
        for off_int, fpath in parts:
            with open(fpath, "rb") as f:
                data = f.read()
            emit_event({"type": "log", "line": "Writing %d bytes to 0x%x..." % (len(data), off_int)})
            part_len = len(data)

            def on_prog(w, t, base=done_bytes, plen=part_len):
                overall = int(((base + (plen * (w / float(max(1, t))))) / float(max(1, total_bytes))) * 100)
                emit_event({"type": "progress", "pct": min(99, overall)})

            rom.flash_defl_image(off_int, data, progress_cb=on_prog)
            done_bytes += part_len
        ser.hard_reset()
        emit_event({"type": "progress", "pct": 100})
        emit_event({"type": "log", "line": "Hard reset complete."})
        emit_event({"type": "done", "ok": True, "engine": "pure-python-rom", "chip": info["chip"]})
        return 0
    except Exception as exc:
        emit_event({"type": "done", "ok": False, "engine": "pure-python-rom", "error": str(exc)})
        return 1
    finally:
        ser.close()


def cmd_erase(args):
    esptool = detect_esptool()
    if esptool["available"]:
        cmd = list(esptool["command"]) + ["--port", args.port, "--baud", str(args.baud), "erase_flash"]
        emit_event({"type": "log", "line": "Running: %s" % " ".join(cmd)})
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=1,
            universal_newlines=True,
        )
        for raw_line in iter(proc.stdout.readline, ""):
            line = raw_line.rstrip("\r\n")
            if line:
                emit_event({"type": "log", "line": line})
        rc = proc.wait()
        if rc == 0:
            emit_event({"type": "progress", "pct": 100})
            emit_event({"type": "done", "ok": True, "engine": "esptool"})
            return 0
        emit_event({"type": "done", "ok": False, "engine": "esptool", "error": "erase_flash failed (exit %d)" % rc})
        return 1

    emit_event({"type": "done", "ok": False, "error": "Full-chip erase requires esptool installed on this node (click Install esptool)."})
    return 1


def cmd_reset(args):
    ser = RawSerialPort(args.port, 115200)
    try:
        ser.open()
        ser.hard_reset()
        print(json.dumps({"ok": True, "port": args.port, "action": "hard_reset"}))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "port": args.port, "error": str(exc)}))
        return 1
    finally:
        ser.close()


def cmd_monitor(args):
    ser = RawSerialPort(args.port, args.baud)
    tx_offset = 0
    if args.tx_file:
        try:
            with open(args.tx_file, "ab"):
                pass
            tx_offset = os.path.getsize(args.tx_file)
        except Exception:
            pass

    try:
        ser.open()
        # Keep EN/IO0 released in normal run state
        ser.set_dtr_rts(dtr=False, rts=False)
        sys.stdout.write("[monitor] connected %s @ %d baud\n" % (args.port, int(args.baud)))
        sys.stdout.flush()
        stdin_fd = sys.stdin.fileno() if not sys.stdin.isatty() else None
        while True:
            watch = [ser.fd]
            if stdin_fd is not None:
                watch.append(stdin_fd)
            r, _, _ = select.select(watch, [], [], 0.1)
            if ser.fd in r:
                chunk = ser.read_available(0.0)
                if chunk:
                    text = chunk.decode("utf-8", errors="replace")
                    sys.stdout.write(text)
                    sys.stdout.flush()
            if stdin_fd is not None and stdin_fd in r:
                try:
                    in_data = os.read(stdin_fd, 4096)
                    if in_data:
                        ser.write(in_data)
                    else:
                        stdin_fd = None
                except Exception:
                    stdin_fd = None
            if args.tx_file and os.path.exists(args.tx_file):
                try:
                    size = os.path.getsize(args.tx_file)
                    if size > tx_offset:
                        with open(args.tx_file, "rb") as tf:
                            tf.seek(tx_offset)
                            out_bytes = tf.read(size - tx_offset)
                        tx_offset = size
                        if out_bytes:
                            ser.write(out_bytes)
                    elif size < tx_offset:
                        tx_offset = size
                except Exception:
                    pass
    except KeyboardInterrupt:
        return 0
    except Exception as exc:
        sys.stderr.write("[monitor] error: %s\n" % exc)
        sys.stderr.flush()
        return 1
    finally:
        ser.close()


def cmd_self_test(_args):
    # SLIP round-trip check
    sample = bytes([0x01, SLIP_END, 0x42, SLIP_ESC, 0x99])
    encoded = slip_encode(sample)
    assert encoded[0] == SLIP_END and encoded[-1] == SLIP_END
    pkts, rem = slip_decode_packets(encoded)
    assert pkts == [sample], "SLIP mismatch: %r" % (pkts,)
    assert rem == b""
    assert esp_checksum(b"\x00\xff") == (ESP_CHECKSUM_MAGIC ^ 0xFF)
    assert chip_name_from_magic(0x00F01D83) == "ESP32"
    assert chip_name_from_magic(0x6921506F) == "ESP32-C3"
    print(json.dumps({"ok": True, "pythonVersion": platform.python_version(), "slip": "ok", "chips": len(CHIP_MAGIC_TABLE)}))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description="Pocket Cloud ESP Flasher Node Worker")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("scan")
    sub.add_parser("self-test")

    p_info = sub.add_parser("chip-info")
    p_info.add_argument("--port", required=True)
    p_info.add_argument("--baud", type=int, default=115200)

    p_flash = sub.add_parser("flash")
    p_flash.add_argument("--port", required=True)
    p_flash.add_argument("--baud", type=int, default=460800)
    p_flash.add_argument("--erase-all", action="store_true")
    p_flash.add_argument("--flash-mode", default="keep")
    p_flash.add_argument("--flash-freq", default="keep")
    p_flash.add_argument("--flash-size", default="detect")
    p_flash.add_argument("--after", default="hard_reset")
    p_flash.add_argument("--part", action="append", required=True)

    p_erase = sub.add_parser("erase")
    p_erase.add_argument("--port", required=True)
    p_erase.add_argument("--baud", type=int, default=460800)

    p_reset = sub.add_parser("reset")
    p_reset.add_argument("--port", required=True)

    p_mon = sub.add_parser("monitor")
    p_mon.add_argument("--port", required=True)
    p_mon.add_argument("--baud", type=int, default=115200)
    p_mon.add_argument("--tx-file", default="")

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    if args.cmd == "scan":
        print(json.dumps(scan_ports()))
        return 0
    if args.cmd == "self-test":
        return cmd_self_test(args)
    if args.cmd == "chip-info":
        return cmd_chip_info(args)
    if args.cmd == "flash":
        return cmd_flash(args)
    if args.cmd == "erase":
        return cmd_erase(args)
    if args.cmd == "reset":
        return cmd_reset(args)
    if args.cmd == "monitor":
        return cmd_monitor(args)
    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
