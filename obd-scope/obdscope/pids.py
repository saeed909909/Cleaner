"""Standard OBD-II Mode 01 PID definitions (SAE J1979).

Each PID has a name, a native (metric) unit, a sensible display range and a
decode function that turns the response data bytes (A, B, C, D ...) into a
number. Display ranges are practical defaults, not the full spec range, and
can be edited per PID in the app.
"""
from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class PidDef:
    pid: int
    name: str
    unit: str
    min: float
    max: float
    nbytes: int
    decode: Callable[[bytes], float]
    known: bool = True


def _ab(d):
    return d[0] * 256 + d[1]


def _trim(d):
    return (d[0] - 128) * 100 / 128


def _pct(d):
    return d[0] * 100 / 255


def _temp(d):
    return d[0] - 40


P = PidDef
_DEFS = [
    P(0x04, "Calculated engine load", "%", 0, 100, 1, _pct),
    P(0x05, "Coolant temperature", "°C", -40, 130, 1, _temp),
    P(0x06, "Short term fuel trim - Bank 1", "%", -25, 25, 1, _trim),
    P(0x07, "Long term fuel trim - Bank 1", "%", -25, 25, 1, _trim),
    P(0x08, "Short term fuel trim - Bank 2", "%", -25, 25, 1, _trim),
    P(0x09, "Long term fuel trim - Bank 2", "%", -25, 25, 1, _trim),
    P(0x0A, "Fuel pressure (gauge)", "kPa", 0, 765, 1, lambda d: d[0] * 3),
    P(0x0B, "Intake manifold pressure (MAP)", "kPa", 0, 255, 1, lambda d: d[0]),
    P(0x0C, "Engine RPM", "rpm", 0, 7000, 2, lambda d: _ab(d) / 4),
    P(0x0D, "Vehicle speed", "km/h", 0, 300, 1, lambda d: d[0]),
    P(0x0E, "Timing advance", "°", -20, 50, 1, lambda d: d[0] / 2 - 64),
    P(0x0F, "Intake air temperature", "°C", -40, 100, 1, _temp),
    P(0x10, "Mass air flow (MAF)", "g/s", 0, 600, 2, lambda d: _ab(d) / 100),
    P(0x11, "Throttle position", "%", 0, 100, 1, _pct),
    P(0x14, "O2 sensor voltage B1S1", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x15, "O2 sensor voltage B1S2", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x16, "O2 sensor voltage B1S3", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x17, "O2 sensor voltage B1S4", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x18, "O2 sensor voltage B2S1", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x19, "O2 sensor voltage B2S2", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x1A, "O2 sensor voltage B2S3", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x1B, "O2 sensor voltage B2S4", "V", 0, 1.275, 2, lambda d: d[0] / 200),
    P(0x1F, "Run time since engine start", "s", 0, 3600, 2, _ab),
    P(0x21, "Distance with MIL on", "km", 0, 1000, 2, _ab),
    P(0x22, "Fuel rail pressure (rel. vacuum)", "kPa", 0, 5177, 2, lambda d: _ab(d) * 0.079),
    P(0x23, "Fuel rail pressure (gauge)", "kPa", 0, 30000, 2, lambda d: _ab(d) * 10),
    P(0x24, "Wideband O2 S1 lambda", "λ", 0, 2, 4, lambda d: _ab(d) * 2 / 65536),
    P(0x25, "Wideband O2 S2 lambda", "λ", 0, 2, 4, lambda d: _ab(d) * 2 / 65536),
    P(0x2C, "Commanded EGR", "%", 0, 100, 1, _pct),
    P(0x2D, "EGR error", "%", -100, 100, 1, _trim),
    P(0x2E, "Commanded evap purge", "%", 0, 100, 1, _pct),
    P(0x2F, "Fuel tank level", "%", 0, 100, 1, _pct),
    P(0x30, "Warm-ups since codes cleared", "", 0, 255, 1, lambda d: d[0]),
    P(0x31, "Distance since codes cleared", "km", 0, 10000, 2, _ab),
    P(0x32, "Evap system vapor pressure", "Pa", -8192, 8192, 2,
      lambda d: int.from_bytes(bytes(d[:2]), "big", signed=True) / 4),
    P(0x33, "Barometric pressure", "kPa", 60, 110, 1, lambda d: d[0]),
    P(0x34, "Wideband O2 S1 lambda (current)", "λ", 0, 2, 4, lambda d: _ab(d) * 2 / 65536),
    P(0x3C, "Catalyst temperature B1S1", "°C", 0, 1000, 2, lambda d: _ab(d) / 10 - 40),
    P(0x3D, "Catalyst temperature B2S1", "°C", 0, 1000, 2, lambda d: _ab(d) / 10 - 40),
    P(0x3E, "Catalyst temperature B1S2", "°C", 0, 1000, 2, lambda d: _ab(d) / 10 - 40),
    P(0x3F, "Catalyst temperature B2S2", "°C", 0, 1000, 2, lambda d: _ab(d) / 10 - 40),
    P(0x42, "Control module voltage", "V", 10, 16, 2, lambda d: _ab(d) / 1000),
    P(0x43, "Absolute load", "%", 0, 200, 2, lambda d: _ab(d) * 100 / 255),
    P(0x44, "Commanded air-fuel equivalence (λ)", "λ", 0.6, 1.2, 2, lambda d: _ab(d) * 2 / 65536),
    P(0x45, "Relative throttle position", "%", 0, 100, 1, _pct),
    P(0x46, "Ambient air temperature", "°C", -40, 60, 1, _temp),
    P(0x47, "Absolute throttle position B", "%", 0, 100, 1, _pct),
    P(0x48, "Absolute throttle position C", "%", 0, 100, 1, _pct),
    P(0x49, "Accelerator pedal position D", "%", 0, 100, 1, _pct),
    P(0x4A, "Accelerator pedal position E", "%", 0, 100, 1, _pct),
    P(0x4B, "Accelerator pedal position F", "%", 0, 100, 1, _pct),
    P(0x4C, "Commanded throttle actuator", "%", 0, 100, 1, _pct),
    P(0x4D, "Time run with MIL on", "min", 0, 1000, 2, _ab),
    P(0x4E, "Time since codes cleared", "min", 0, 10000, 2, _ab),
    P(0x52, "Ethanol fuel %", "%", 0, 100, 1, _pct),
    P(0x59, "Fuel rail absolute pressure", "kPa", 0, 30000, 2, lambda d: _ab(d) * 10),
    P(0x5A, "Relative accelerator pedal position", "%", 0, 100, 1, _pct),
    P(0x5B, "Hybrid battery remaining life", "%", 0, 100, 1, _pct),
    P(0x5C, "Engine oil temperature", "°C", -40, 160, 1, _temp),
    P(0x5D, "Fuel injection timing", "°", -210, 302, 2, lambda d: _ab(d) / 128 - 210),
    P(0x5E, "Engine fuel rate", "L/h", 0, 150, 2, lambda d: _ab(d) / 20),
    P(0x61, "Driver's demand engine torque", "%", -125, 130, 1, lambda d: d[0] - 125),
    P(0x62, "Actual engine torque", "%", -125, 130, 1, lambda d: d[0] - 125),
    P(0x63, "Engine reference torque", "Nm", 0, 2000, 2, _ab),
    P(0xA6, "Odometer", "km", 0, 500000, 4,
      lambda d: int.from_bytes(bytes(d[:4]), "big") / 10),
]

PIDS = {p.pid: p for p in _DEFS}

# "PIDs supported" bitmask queries: never plotted.
RANGE_PIDS = set(range(0x00, 0x100, 0x20))
# Status / bit-encoded PIDs that are not a single number: hidden from the list.
NON_NUMERIC = {0x01, 0x02, 0x03, 0x12, 0x13, 0x1C, 0x1D, 0x1E, 0x41, 0x51,
               0x4F, 0x50, 0x64, 0x65, 0x66, 0x67, 0x68}


def get_def(pid: int) -> PidDef:
    """Definition for a PID; unknown PIDs are shown as their raw first byte."""
    if pid in PIDS:
        return PIDS[pid]
    return PidDef(pid, f"PID 0x{pid:02X} (raw byte A)", "", 0, 255, 1,
                  lambda d: d[0], known=False)


def is_plottable(pid: int) -> bool:
    return pid not in RANGE_PIDS and pid not in NON_NUMERIC


# ---- unit conversion -------------------------------------------------------
# native unit -> (imperial unit, scale, offset): imperial = native*scale+offset
IMPERIAL = {
    "°C": ("°F", 1.8, 32.0),
    "km/h": ("mph", 0.621371, 0.0),
    "kPa": ("psi", 0.1450377, 0.0),
    "km": ("mi", 0.621371, 0.0),
    "L/h": ("gal/h", 0.264172, 0.0),
    "Nm": ("lb·ft", 0.737562, 0.0),
}


def unit_label(unit: str, imperial: bool) -> str:
    if imperial and unit in IMPERIAL:
        return IMPERIAL[unit][0]
    return unit


def to_display(unit: str, value: float, imperial: bool) -> float:
    if imperial and unit in IMPERIAL:
        _, s, o = IMPERIAL[unit]
        return value * s + o
    return value


def from_display(unit: str, value: float, imperial: bool) -> float:
    if imperial and unit in IMPERIAL:
        _, s, o = IMPERIAL[unit]
        return (value - o) / s
    return value
