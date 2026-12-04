"""A fake car on a virtual CAN bus, for trying the app without hardware.

It answers OBD-II Mode 01 requests as a PCM (0x7E8) and a TCM (0x7E9), and
broadcasts a few made-up periodic frames so the bus monitor has traffic.
The numbers are invented: idle, then a full-throttle pull every 25 s.
"""
import math
import random
import threading
import time

import can

PCM_PIDS = {0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F,
            0x10, 0x11, 0x1F, 0x2F, 0x33, 0x42, 0x45, 0x46, 0x49, 0x4C, 0x5C,
            0x61, 0x62, 0x63}
TCM_PIDS = {0x0D, 0x42}


def _masks(pids):
    out = {}
    top = max(pids)
    for base in range(0, 0x100, 0x20):
        if base > top:
            break
        m = 0
        for i in range(32):
            p = base + i + 1
            if p in pids or (i == 31 and top > p):
                m |= 1 << (31 - i)
        out[base] = m.to_bytes(4, "big")
    return out


class SimulatedCar(threading.Thread):
    def __init__(self, channel):
        super().__init__(daemon=True)
        self.bus = can.Bus(interface="virtual", channel=channel)
        self._stop = threading.Event()
        self.t0 = time.monotonic()
        self.masks = {0x7E8: _masks(PCM_PIDS), 0x7E9: _masks(TCM_PIDS)}
        self.counter = 0

    def stop(self):
        self._stop.set()
        self.join(1.0)
        self.bus.shutdown()

    # ---- engine model -------------------------------------------------------
    def state(self):
        t = time.monotonic() - self.t0
        cyc = t % 25.0
        if 8 <= cyc < 14:                      # 6 s pull, 2500 -> 6200 rpm
            k = (cyc - 8) / 6
            rpm, thr, gear_speed = 2500 + 3700 * k ** 0.9, 100, 60 + 90 * k
        elif 14 <= cyc < 17:                   # lift, coast down
            k = (cyc - 14) / 3
            rpm, thr, gear_speed = 6200 - 4700 * k, 0, 150 - 60 * k
        else:
            rpm, thr, gear_speed = 750 + 40 * math.sin(t * 3), 4, 0
        boost = max(0.0, (rpm - 2000) / 4200) * 78 if thr > 50 else 0
        rnd = random.uniform
        return {
            "rpm": rpm + rnd(-15, 15), "thr": thr, "speed": gear_speed,
            "coolant": min(95, 40 + t * 0.6) + rnd(-0.4, 0.4),
            "iat": 30 + boost * 0.25 + rnd(-0.5, 0.5),
            "map": (101 + boost) if thr > 50 else 35 + rnd(-2, 2),
            "load": thr * 0.95 + 18, "maf": rpm * (thr + 5) / 900,
            "timing": 12 + 10 * (thr < 50) + rnd(-1, 1), "oil": min(110, 35 + t * 0.4),
            "volt": 14.2 + rnd(-0.08, 0.08), "stft1": rnd(-3, 3), "stft2": rnd(-3, 3),
            "torque": 15 + thr * 0.85, "t": t,
        }

    def encode(self, pid, s):
        b = lambda v: max(0, min(255, int(round(v))))
        w = lambda v: max(0, min(65535, int(round(v)))).to_bytes(2, "big")
        enc = {
            0x04: lambda: [b(s["load"] * 2.55)], 0x05: lambda: [b(s["coolant"] + 40)],
            0x06: lambda: [b(s["stft1"] * 1.28 + 128)], 0x07: lambda: [b(130)],
            0x08: lambda: [b(s["stft2"] * 1.28 + 128)], 0x09: lambda: [b(126)],
            0x0B: lambda: [b(s["map"])], 0x0C: lambda: list(w(s["rpm"] * 4)),
            0x0D: lambda: [b(s["speed"])], 0x0E: lambda: [b((s["timing"] + 64) * 2)],
            0x0F: lambda: [b(s["iat"] + 40)], 0x10: lambda: list(w(s["maf"] * 100)),
            0x11: lambda: [b(s["thr"] * 2.55)], 0x1F: lambda: list(w(s["t"])),
            0x2F: lambda: [b(62 * 2.55)], 0x33: lambda: [101],
            0x42: lambda: list(w(s["volt"] * 1000)), 0x45: lambda: [b(s["thr"] * 2.55)],
            0x46: lambda: [b(25 + 40)], 0x49: lambda: [b(s["thr"] * 2.55)],
            0x4C: lambda: [b(s["thr"] * 2.55)], 0x5C: lambda: [b(s["oil"] + 40)],
            0x61: lambda: [b(s["torque"] + 125)], 0x62: lambda: [b(s["torque"] + 125)],
            0x63: lambda: list(w(881)),
        }
        return enc[pid]()

    # ---- main loop ----------------------------------------------------------
    def run(self):
        next_fast = next_slow = time.monotonic()
        while not self._stop.is_set():
            try:
                msg = self.bus.recv(0.002)
            except Exception:
                break
            if msg is not None:
                self.answer(msg)
            now = time.monotonic()
            if now >= next_fast:               # 50 Hz made-up broadcast frames
                next_fast = now + 0.02
                s = self.state()
                self.counter = (self.counter + 1) & 0xFF
                rpm = int(s["rpm"]).to_bytes(2, "big")
                self.send(0x0A0, [rpm[0], rpm[1], int(s["thr"] * 2.5) & 0xFF, 0, 0, 0, 0, self.counter])
                spd = int(s["speed"] * 100).to_bytes(2, "big")
                self.send(0x1C0, [spd[0], spd[1], spd[0], spd[1], 0, 0, self.counter & 0x0F, 0])
            if now >= next_slow:               # 2 Hz
                next_slow = now + 0.5
                s = self.state()
                self.send(0x2F0, [int(s["coolant"] + 40) & 0xFF, int(s["iat"] + 40) & 0xFF,
                                  int(s["oil"] + 40) & 0xFF, 0x12, 0x34, 0, 0, 0])

    def send(self, arb, data):
        try:
            self.bus.send(can.Message(arbitration_id=arb, data=data, is_extended_id=False))
        except Exception:
            pass

    def answer(self, msg):
        d = msg.data
        if msg.is_extended_id or len(d) < 3 or d[1] != 0x01:
            return
        if msg.arbitration_id == 0x7DF:
            targets = [0x7E8, 0x7E9]
        elif msg.arbitration_id in (0x7E0, 0x7E1):
            targets = [msg.arbitration_id + 8]
        else:
            return
        pid = d[2]
        for rx in targets:
            if pid % 0x20 == 0:
                if pid not in self.masks[rx]:
                    continue
                payload = list(self.masks[rx][pid])
            else:
                if pid not in (PCM_PIDS if rx == 0x7E8 else TCM_PIDS):
                    continue
                payload = self.encode(pid, self.state())
            data = [2 + len(payload), 0x41, pid] + payload
            data += [0] * (8 - len(data))
            time.sleep(0.008)      # a real PCM takes a few ms to answer
            self.send(rx, data)
