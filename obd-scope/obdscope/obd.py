"""CAN connection, OBD-II Mode 01 requests, PID scanning, polling and a raw
bus monitor. Everything here runs in background threads; the GUI reads
results from thread-safe queues and snapshots.
"""
import os
import queue
import sys
import threading
import time

import can

from . import pids as piddb

FUNCTIONAL_ID = 0x7DF            # "all ECUs" request ID (11-bit OBD-II)
RESPONSE_IDS = range(0x7E8, 0x7F0)  # ECU response IDs; request ID = response - 8
ECU_NAMES = {0x7E8: "PCM (engine)", 0x7E9: "TCM (trans)"}

# Poll priority: how often a PID is requested relative to the fastest.
PRIORITIES = {"High": 1, "Normal": 2, "Low": 5}

INTERFACES = {
    "gs_usb (candleLight firmware)": "gs_usb",
    "slcan (serial / COM port firmware)": "slcan",
    "socketcan (Linux can0)": "socketcan",
    "Simulator (no hardware)": "sim",
}


def ecu_name(rx_id: int) -> str:
    return ECU_NAMES.get(rx_id, f"ECU 0x{rx_id:03X}")


def _windows_libusb():
    """gs_usb needs libusb-1.0.dll on Windows; libusb-package ships it."""
    if sys.platform != "win32":
        return
    try:
        import libusb_package
        path = os.path.dirname(str(libusb_package.get_library_path()))
        os.environ["PATH"] = path + os.pathsep + os.environ.get("PATH", "")
        if hasattr(os, "add_dll_directory"):
            os.add_dll_directory(path)
    except Exception:
        pass


def open_bus(kind: str, channel: str, bitrate: int):
    """Open a python-can bus. Returns (bus, simulator_or_None)."""
    if kind == "sim":
        from .sim import SimulatedCar
        sim = SimulatedCar("obdscope-sim")
        sim.start()
        return can.Bus(interface="virtual", channel="obdscope-sim"), sim
    if kind == "gs_usb":
        _windows_libusb()
        idx = int(channel or 0)
        return can.Bus(interface="gs_usb", channel=idx, index=idx, bitrate=bitrate), None
    if kind == "slcan":
        return can.Bus(interface="slcan", channel=channel, bitrate=bitrate), None
    if kind == "socketcan":
        # bitrate is set outside: sudo ip link set can0 up type can bitrate 500000
        return can.Bus(interface="socketcan", channel=channel or "can0"), None
    raise ValueError(f"Unknown interface {kind}")


class BusMonitor:
    """Per-ID statistics of every frame seen on the bus (the "sniffer")."""

    def __init__(self):
        self.lock = threading.Lock()
        self.ids = {}
        self.total = 0

    def update(self, msg, now):
        data = bytes(msg.data)
        key = (msg.arbitration_id, msg.is_extended_id)
        with self.lock:
            self.total += 1
            rec = self.ids.get(key)
            if rec is None:
                rec = self.ids[key] = {
                    "count": 0, "data": b"", "last": now, "period": 0.0,
                    "changed": [now] * len(data), "fd": msg.is_fd,
                }
            else:
                dt = now - rec["last"]
                rec["period"] = dt if rec["period"] == 0 else rec["period"] * 0.9 + dt * 0.1
            prev = rec["data"]
            ch = rec["changed"]
            if len(ch) < len(data):
                ch.extend([now] * (len(data) - len(ch)))
            for i, b in enumerate(data):
                if i >= len(prev) or prev[i] != b:
                    ch[i] = now
            rec["data"] = data
            rec["count"] += 1
            rec["last"] = now

    def snapshot(self):
        with self.lock:
            return self.total, {k: dict(v, changed=list(v["changed"])) for k, v in self.ids.items()}

    def clear(self):
        with self.lock:
            self.ids.clear()
            self.total = 0


class ObdSession:
    """Owns the bus: one reader thread, optional poller thread."""

    def __init__(self, bus, sim=None):
        self.bus = bus
        self.sim = sim
        self.t0 = time.monotonic()
        self.monitor = BusMonitor()
        self.samples = queue.Queue()     # (t, pid, value) from the poller
        self.errors = queue.Queue()
        self.stats = {"requests": 0, "responses": 0, "timeouts": 0}
        self._waiters = []
        self._wlock = threading.Lock()
        self._tx_lock = threading.Lock()
        self._raw_logger = None
        self._raw_lock = threading.Lock()
        self._stop = threading.Event()
        self._poll_stop = threading.Event()
        self._poll_thread = None
        self._entries = []
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def now(self):
        return time.monotonic() - self.t0

    # ---- reader -------------------------------------------------------------
    def _read_loop(self):
        while not self._stop.is_set():
            try:
                msg = self.bus.recv(0.1)
            except Exception as e:  # adapter unplugged etc.
                self.errors.put(f"Bus read error: {e}")
                time.sleep(0.5)
                continue
            if msg is None or msg.is_error_frame:
                continue
            now = self.now()
            self.monitor.update(msg, now)
            with self._raw_lock:
                if self._raw_logger is not None:
                    try:
                        self._raw_logger.on_message_received(msg)
                    except Exception as e:
                        self.errors.put(f"Raw log error: {e}")
            d = msg.data
            if (not msg.is_extended_id and msg.arbitration_id in RESPONSE_IDS
                    and len(d) >= 3 and d[1] == 0x41):
                with self._wlock:
                    for w in self._waiters:
                        if d[2] == w["pid"] and (w["rx"] is None or msg.arbitration_id in w["rx"]):
                            w["q"].put((msg.arbitration_id, bytes(d)))

    # ---- requests -----------------------------------------------------------
    def request(self, pid, tx_id=FUNCTIONAL_ID, rx=None, timeout=0.1, collect=False):
        """Send Mode 01 request. Returns (rx_id, payload) or list of them if collect."""
        w = {"pid": pid, "rx": rx, "q": queue.Queue()}
        with self._wlock:
            self._waiters.append(w)
        try:
            msg = can.Message(arbitration_id=tx_id, is_extended_id=False,
                              data=[0x02, 0x01, pid, 0, 0, 0, 0, 0])
            with self._tx_lock:
                self.bus.send(msg, timeout=0.2)
            self.stats["requests"] += 1
            end = time.monotonic() + timeout
            results = []
            while True:
                left = end - time.monotonic()
                if left <= 0:
                    break
                try:
                    rx_id, d = w["q"].get(timeout=left)
                except queue.Empty:
                    break
                n = d[0] & 0x0F                  # ISO-TP single frame length
                payload = d[3:1 + n] if 3 <= n <= 7 else d[3:]
                self.stats["responses"] += 1
                if not collect:
                    return rx_id, payload
                results.append((rx_id, payload))
            if not collect:
                self.stats["timeouts"] += 1
                return None
            return results
        finally:
            with self._wlock:
                self._waiters.remove(w)

    def scan(self):
        """Ask every ECU which Mode 01 PIDs it supports.
        Returns {pid: [rx_id, ...]} for plottable PIDs."""
        supported = {}
        for base in range(0x00, 0x100, 0x20):
            resps = self.request(base, collect=True, timeout=0.3)
            if not resps:
                if base == 0:
                    raise RuntimeError(
                        "No ECU answered. Check: ignition ON or engine running, "
                        "adapter plugged into the OBD port, bitrate 500000.")
                break
            more = False
            for rx_id, data in resps:
                if len(data) < 4:
                    continue
                mask = int.from_bytes(data[:4], "big")
                for i in range(32):
                    if mask & (1 << (31 - i)):
                        pid = base + i + 1
                        if i == 31:
                            more = True
                        elif piddb.is_plottable(pid):
                            supported.setdefault(pid, [])
                            if rx_id not in supported[pid]:
                                supported[pid].append(rx_id)
            if not more:
                break
        return supported

    # ---- polling ------------------------------------------------------------
    def set_entries(self, entries):
        """entries: list of (pid, rx_id, priority_name) in poll order."""
        self._entries = list(entries)

    def start_polling(self, timeout=0.1):
        if self._poll_thread and self._poll_thread.is_alive():
            return
        self._poll_stop.clear()
        self._poll_thread = threading.Thread(target=self._poll_loop, args=(timeout,), daemon=True)
        self._poll_thread.start()

    def stop_polling(self):
        self._poll_stop.set()
        if self._poll_thread:
            self._poll_thread.join(1.0)
        self._poll_thread = None

    @property
    def polling(self):
        return bool(self._poll_thread and self._poll_thread.is_alive())

    def _poll_loop(self, timeout):
        cycle = 0
        while not self._poll_stop.is_set():
            entries = self._entries
            did = False
            for pid, rx_id, prio in entries:
                if self._poll_stop.is_set():
                    break
                if cycle % PRIORITIES.get(prio, 1):
                    continue
                did = True
                try:
                    r = self.request(pid, tx_id=rx_id - 8, rx={rx_id}, timeout=timeout)
                except Exception as e:
                    self.errors.put(f"Send error: {e}")
                    time.sleep(0.5)
                    continue
                if r is None:
                    continue
                d = piddb.get_def(pid)
                if len(r[1]) < d.nbytes:
                    continue
                try:
                    self.samples.put((self.now(), pid, float(d.decode(r[1]))))
                except Exception:
                    pass
            cycle += 1
            if not did:
                time.sleep(0.05)

    # ---- raw logging --------------------------------------------------------
    def start_raw_log(self, path):
        with self._raw_lock:
            self._raw_logger = can.Logger(path)

    def stop_raw_log(self):
        with self._raw_lock:
            if self._raw_logger is not None:
                self._raw_logger.stop()
                self._raw_logger = None

    def close(self):
        self.stop_polling()
        self._stop.set()
        self._reader.join(1.0)
        self.stop_raw_log()
        try:
            self.bus.shutdown()
        except Exception:
            pass
        if self.sim:
            self.sim.stop()
