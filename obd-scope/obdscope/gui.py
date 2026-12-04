"""OBD Scope main window: connect, scan PIDs, choose and style them, watch
live numbers and graphs, sniff the raw bus and log to files."""
import csv
import json
import os
import queue
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass, asdict

import numpy as np
import pyqtgraph as pg
from PySide6 import QtCore, QtGui, QtWidgets

from . import pids as piddb
from .obd import INTERFACES, PRIORITIES, ObdSession, ecu_name, open_bus

APP = "OBD Scope"
CONFIG_PATH = os.path.join(os.path.expanduser("~"), ".obdscope.json")
MAX_POINTS = 20000
PALETTE = ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#42d4f4",
           "#f032e6", "#bfef45", "#fabed4", "#469990", "#dcbeff", "#ffd8b1",
           "#aaffc3", "#a9a9a9", "#ffffff", "#9A6324"]
DEFAULT_ON = [0x0C, 0x0D, 0x05, 0x0F, 0x0B, 0x11, 0x42]
DEFAULT_HIGH = {0x0C, 0x0D, 0x0B, 0x11, 0x10, 0x49, 0x0E}
DEFAULT_LOW = {0x05, 0x5C, 0x46, 0x33, 0x2F, 0x1F, 0x07, 0x09, 0x42, 0x63}
WINDOWS = [("10 s", 10), ("30 s", 30), ("1 min", 60), ("2 min", 120), ("5 min", 300)]


@dataclass
class Channel:
    pid: int
    ecu: int
    enabled: bool
    color: str
    width: int
    priority: str
    min: float          # native (metric) units
    max: float

    @property
    def d(self):
        return piddb.get_def(self.pid)


def fmt(v):
    if v is None:
        return ""
    if v == 0:
        return "0"
    a = abs(v)
    if a >= 1000:
        return f"{v:.0f}"
    if a >= 100:
        return f"{v:.1f}"
    if a >= 1:
        return f"{v:.2f}"
    return f"{v:.3f}"


class MainWindow(QtWidgets.QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle(APP)
        self.resize(1400, 860)
        self.session = None
        self.cfg = self._read_json(CONFIG_PATH) or {}
        self.channels = []
        self.buffers = {}         # pid -> (deque t, deque v)
        self.vstats = {}          # pid -> [last, min, max]
        self.curves = {}          # pid -> (curve, channel)
        self.plots = []
        self.csv_file = None
        self.csv_writer = None
        self.csv_cols = []
        self.csv_imperial = False
        self.latest = {}
        self.scan_result = None
        self.scanning = False
        self._building = False
        self._rate_mark = (time.monotonic(), 0, 0)
        self._rates = (0.0, 0.0)
        self._tick_n = 0

        self._build_ui()
        self._load_channels_from_cfg()
        self._refresh_ports()
        self._set_connected(False)

        self.timer = QtCore.QTimer(self, interval=50, timeout=self._tick)
        self.timer.start()
        self.mon_timer = QtCore.QTimer(self, interval=250, timeout=self._refresh_monitor)
        self.mon_timer.start()

    # ======================================================================
    # UI construction
    # ======================================================================
    def _build_ui(self):
        central = QtWidgets.QWidget()
        self.setCentralWidget(central)
        v = QtWidgets.QVBoxLayout(central)

        # --- connection row
        r1 = QtWidgets.QHBoxLayout()
        self.iface = QtWidgets.QComboBox()
        self.iface.addItems(list(INTERFACES))
        saved_iface = self.cfg.get("interface")
        if saved_iface in INTERFACES:
            self.iface.setCurrentText(saved_iface)
        self.iface.currentTextChanged.connect(self._refresh_ports)
        self.port = QtWidgets.QComboBox(editable=True)
        self.port.setMinimumWidth(140)
        self.refresh_btn = QtWidgets.QPushButton("↻", toolTip="Refresh ports")
        self.refresh_btn.setFixedWidth(32)
        self.refresh_btn.clicked.connect(self._refresh_ports)
        self.bitrate = QtWidgets.QComboBox(editable=True)
        self.bitrate.addItems(["500000", "250000", "125000", "1000000"])
        self.bitrate.setCurrentText(str(self.cfg.get("bitrate", 500000)))
        self.connect_btn = QtWidgets.QPushButton("Connect")
        self.connect_btn.setMinimumWidth(110)
        self.connect_btn.clicked.connect(self._toggle_connect)
        for w in (QtWidgets.QLabel("Adapter:"), self.iface, QtWidgets.QLabel("Port / channel:"),
                  self.port, self.refresh_btn, QtWidgets.QLabel("Bitrate:"), self.bitrate,
                  self.connect_btn):
            r1.addWidget(w)
        r1.addStretch()
        self.units = QtWidgets.QComboBox()
        self.units.addItems(["Metric", "Imperial"])
        self.units.setCurrentText(self.cfg.get("units", "Metric"))
        self.units.currentTextChanged.connect(self._units_changed)
        r1.addWidget(QtWidgets.QLabel("Units:"))
        r1.addWidget(self.units)
        v.addLayout(r1)

        # --- action row
        r2 = QtWidgets.QHBoxLayout()
        self.scan_btn = QtWidgets.QPushButton("Scan PIDs")
        self.scan_btn.clicked.connect(self._scan)
        self.poll_btn = QtWidgets.QPushButton("▶ Start reading")
        self.poll_btn.clicked.connect(self._toggle_poll)
        self.csv_btn = QtWidgets.QPushButton("● Log PIDs (CSV)")
        self.csv_btn.clicked.connect(self._toggle_csv)
        self.raw_btn = QtWidgets.QPushButton("● Log raw CAN")
        self.raw_btn.clicked.connect(self._toggle_raw)
        for w in (self.scan_btn, self.poll_btn, self.csv_btn, self.raw_btn):
            w.setMinimumWidth(130)
            r2.addWidget(w)
        r2.addStretch()
        self.status = QtWidgets.QLabel("Not connected")
        r2.addWidget(self.status)
        v.addLayout(r2)

        # --- tabs
        self.tabs = QtWidgets.QTabWidget()
        v.addWidget(self.tabs, 1)
        self.tabs.addTab(self._build_pid_tab(), "1. PIDs")
        self.tabs.addTab(self._build_live_tab(), "2. Live")
        self.tabs.addTab(self._build_monitor_tab(), "3. Bus monitor (sniffer)")

    def _build_pid_tab(self):
        w = QtWidgets.QWidget()
        h = QtWidgets.QHBoxLayout(w)
        left = QtWidgets.QVBoxLayout()
        self.pid_hint = QtWidgets.QLabel()
        self.pid_hint.setWordWrap(True)
        left.addWidget(self.pid_hint)
        self.pid_table = QtWidgets.QTableWidget(0, 10)
        self.pid_table.setHorizontalHeaderLabels(
            ["Show", "PID", "Name", "Unit", "Min", "Max", "Color", "Line", "Poll rate", "ECU"])
        self.pid_table.setSelectionBehavior(QtWidgets.QAbstractItemView.SelectRows)
        self.pid_table.setSelectionMode(QtWidgets.QAbstractItemView.SingleSelection)
        self.pid_table.verticalHeader().setVisible(False)
        hh = self.pid_table.horizontalHeader()
        hh.setSectionResizeMode(QtWidgets.QHeaderView.ResizeToContents)
        hh.setSectionResizeMode(2, QtWidgets.QHeaderView.Stretch)
        self.pid_table.itemChanged.connect(self._pid_item_changed)
        left.addWidget(self.pid_table)
        h.addLayout(left, 1)

        side = QtWidgets.QVBoxLayout()
        for text, fn in [("▲ Move up", lambda: self._move(-1)), ("▼ Move down", lambda: self._move(1)),
                         ("⤒ Move to top", lambda: self._move(-999)), (None, None),
                         ("Show all", lambda: self._check_all(True)),
                         ("Show none", lambda: self._check_all(False)), (None, None),
                         ("Save layout…", self._save_layout), ("Load layout…", self._load_layout),
                         ("Reset colors", self._reset_colors)]:
            if text is None:
                side.addSpacing(14)
                continue
            b = QtWidgets.QPushButton(text)
            b.clicked.connect(fn)
            side.addWidget(b)
        side.addStretch()
        tip = QtWidgets.QLabel(
            "Order here = order on the Live tab.\n\nPoll rate: High is read every "
            "cycle, Normal every 2nd, Low every 5th. Fewer and lower-rate PIDs "
            "= faster updates for the rest.\n\nMin / Max set the graph range "
            "(in the units shown).")
        tip.setWordWrap(True)
        tip.setMaximumWidth(200)
        side.addWidget(tip)
        h.addLayout(side)
        return w

    def _build_live_tab(self):
        split = QtWidgets.QSplitter()
        lw = QtWidgets.QWidget()
        lv = QtWidgets.QVBoxLayout(lw)
        lv.setContentsMargins(0, 0, 0, 0)
        self.live_table = QtWidgets.QTableWidget(0, 5)
        self.live_table.setHorizontalHeaderLabels(["Name", "Value", "Unit", "Min", "Max"])
        self.live_table.verticalHeader().setVisible(False)
        self.live_table.setEditTriggers(QtWidgets.QAbstractItemView.NoEditTriggers)
        hh = self.live_table.horizontalHeader()
        hh.setSectionResizeMode(QtWidgets.QHeaderView.ResizeToContents)
        hh.setSectionResizeMode(0, QtWidgets.QHeaderView.Stretch)
        f = self.live_table.font()
        f.setPointSize(f.pointSize() + 2)
        self.live_table.setFont(f)
        lv.addWidget(self.live_table)
        rb = QtWidgets.QPushButton("Reset min / max")
        rb.clicked.connect(self._reset_minmax)
        lv.addWidget(rb)
        split.addWidget(lw)

        gw = QtWidgets.QWidget()
        gv = QtWidgets.QVBoxLayout(gw)
        gv.setContentsMargins(0, 0, 0, 0)
        ctl = QtWidgets.QHBoxLayout()
        self.window_cb = QtWidgets.QComboBox()
        for name, sec in WINDOWS:
            self.window_cb.addItem(name, sec)
        self.window_cb.setCurrentIndex(self.cfg.get("window_idx", 1))
        self.window_cb.currentIndexChanged.connect(self._rebuild_live)
        self.view_cb = QtWidgets.QComboBox()
        self.view_cb.addItems(["Stacked (one graph each)", "Overlay (% of range)"])
        self.view_cb.setCurrentIndex(self.cfg.get("view_idx", 0))
        self.view_cb.currentIndexChanged.connect(self._rebuild_live)
        self.autoscale = QtWidgets.QCheckBox("Auto-scale Y")
        self.autoscale.toggled.connect(self._rebuild_live)
        self.pause_btn = QtWidgets.QPushButton("⏸ Pause", checkable=True)
        clear_btn = QtWidgets.QPushButton("Clear graphs")
        clear_btn.clicked.connect(self._clear_data)
        for x in (QtWidgets.QLabel("Time window:"), self.window_cb, QtWidgets.QLabel("View:"),
                  self.view_cb, self.autoscale, self.pause_btn, clear_btn):
            ctl.addWidget(x)
        ctl.addStretch()
        gv.addLayout(ctl)
        self.glw = pg.GraphicsLayoutWidget()
        self.scroll = QtWidgets.QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.scroll.setWidget(self.glw)
        gv.addWidget(self.scroll)
        split.addWidget(gw)
        split.setSizes([380, 1000])
        return split

    def _build_monitor_tab(self):
        w = QtWidgets.QWidget()
        v = QtWidgets.QVBoxLayout(w)
        ctl = QtWidgets.QHBoxLayout()
        self.mon_pause = QtWidgets.QPushButton("⏸ Pause", checkable=True)
        mclear = QtWidgets.QPushButton("Clear")
        mclear.clicked.connect(lambda: self.session and self.session.monitor.clear())
        self.mon_filter = QtWidgets.QLineEdit(placeholderText="Filter IDs (hex, e.g. 7E8 or 1C)")
        self.mon_filter.setMaximumWidth(260)
        self.mon_hl = QtWidgets.QDoubleSpinBox(minimum=0.1, maximum=10, value=1.0, singleStep=0.5,
                                               suffix=" s")
        self.mon_count = QtWidgets.QLabel()
        for x in (self.mon_pause, mclear, self.mon_filter,
                  QtWidgets.QLabel("Highlight bytes changed within:"), self.mon_hl):
            ctl.addWidget(x)
        ctl.addStretch()
        ctl.addWidget(self.mon_count)
        v.addLayout(ctl)
        info = QtWidgets.QLabel(
            "Every frame on the bus, one row per ID. Listening only: this tab sends nothing. "
            "Bytes that just changed light up, which is how you find e.g. which byte follows "
            "RPM, throttle or a button press. Use 'Log raw CAN' to record for later decoding.")
        info.setWordWrap(True)
        v.addWidget(info)
        cols = ["ID", "Type", "Len"] + [f"B{i}" for i in range(8)] + ["More bytes", "Count", "Rate Hz", "Age s"]
        self.mon_table = QtWidgets.QTableWidget(0, len(cols))
        self.mon_table.setHorizontalHeaderLabels(cols)
        self.mon_table.verticalHeader().setVisible(False)
        self.mon_table.setEditTriggers(QtWidgets.QAbstractItemView.NoEditTriggers)
        self.mon_table.horizontalHeader().setSectionResizeMode(QtWidgets.QHeaderView.ResizeToContents)
        mono = QtGui.QFontDatabase.systemFont(QtGui.QFontDatabase.FixedFont)
        self.mon_table.setFont(mono)
        v.addWidget(self.mon_table)
        return w

    # ======================================================================
    # Connection
    # ======================================================================
    def _kind(self):
        return INTERFACES[self.iface.currentText()]

    def _refresh_ports(self):
        kind = self._kind()
        cur = self.port.currentText()
        self.port.clear()
        if kind == "slcan":
            try:
                from serial.tools import list_ports
                ports = [p.device for p in list_ports.comports()]
            except Exception:
                ports = []
            self.port.addItems(ports or ["COM3"])
        elif kind == "gs_usb":
            self.port.addItems(["0", "1"])
        elif kind == "socketcan":
            self.port.addItems(["can0", "can1"])
        else:
            self.port.addItems(["simulated car"])
        saved = self.cfg.get("port")
        if saved and kind == INTERFACES.get(self.cfg.get("interface")):
            self.port.setCurrentText(saved)
        elif cur and self.port.findText(cur) >= 0:
            self.port.setCurrentText(cur)

    def _toggle_connect(self):
        if self.session:
            self._disconnect()
            return
        try:
            bitrate = int(self.bitrate.currentText())
        except ValueError:
            QtWidgets.QMessageBox.warning(self, APP, "Bitrate must be a number, e.g. 500000.")
            return
        kind = self._kind()
        QtWidgets.QApplication.setOverrideCursor(QtCore.Qt.WaitCursor)
        try:
            bus, sim = open_bus(kind, self.port.currentText().strip(), bitrate)
        except Exception as e:
            QtWidgets.QApplication.restoreOverrideCursor()
            hints = {
                "gs_usb": "• Is the adapter plugged in?\n• Windows: the adapter needs the WinUSB "
                          "driver (install with Zadig, see README).\n• If it shows up as a COM port "
                          "instead, it has slcan firmware: pick 'slcan' above.",
                "slcan": "• Pick the right COM port (Device Manager → Ports).\n• Close any other "
                         "program using the port.\n• If no COM port appears, it probably has "
                         "candleLight firmware: pick 'gs_usb' above.",
                "socketcan": "• Bring the interface up first:\n  sudo ip link set can0 up type can "
                             "bitrate 500000",
            }
            QtWidgets.QMessageBox.critical(self, APP, f"Could not open the adapter:\n{e}\n\n"
                                           + hints.get(kind, ""))
            return
        QtWidgets.QApplication.restoreOverrideCursor()
        self.session = ObdSession(bus, sim)
        self._clear_data()
        self._set_connected(True)
        self._save_config()
        if not self.channels:
            self._scan()

    def _disconnect(self):
        if self.csv_file:
            self._toggle_csv()
        if self.session:
            self.session.close()
        self.session = None
        self.raw_btn.setText("● Log raw CAN")
        self._set_connected(False)

    def _set_connected(self, on):
        self.connect_btn.setText("Disconnect" if on else "Connect")
        for w in (self.iface, self.port, self.bitrate, self.refresh_btn):
            w.setEnabled(not on)
        for w in (self.scan_btn, self.poll_btn, self.raw_btn):
            w.setEnabled(on)
        self.poll_btn.setText("▶ Start reading")
        if not on:
            self.status.setText("Not connected")
        self._update_hint()

    # ======================================================================
    # Scanning and channel list
    # ======================================================================
    def _scan(self):
        if not self.session or self.scanning:
            return
        self.was_polling = self.session.polling
        self.session.stop_polling()
        self.scanning = True
        self.scan_btn.setEnabled(False)
        self.scan_btn.setText("Scanning…")
        s = self.session

        def work():
            try:
                self.scan_result = ("ok", s.scan())
            except Exception as e:
                self.scan_result = ("err", str(e))
        threading.Thread(target=work, daemon=True).start()

    def _scan_done(self, result):
        self.scanning = False
        self.scan_btn.setEnabled(bool(self.session))
        self.scan_btn.setText("Scan PIDs")
        kind, data = result
        if kind == "err":
            QtWidgets.QMessageBox.warning(self, APP, f"Scan failed:\n{data}")
            return
        saved = self.cfg.get("pids", {})
        chans = []
        for pid, ecus in data.items():
            chans.append(self._make_channel(pid, ecus, saved.get(f"0x{pid:02X}")))
        order = {int(k, 16): v.get("order", 999) for k, v in saved.items()}
        chans.sort(key=lambda c: (order.get(c.pid, 999),
                                  DEFAULT_ON.index(c.pid) if c.pid in DEFAULT_ON else 99, c.pid))
        self.channels = chans
        self._channels_changed()
        self.tabs.setCurrentIndex(0)
        self.status.setText(f"Found {len(chans)} readable PIDs")
        if self.was_polling:
            self._toggle_poll()

    def _make_channel(self, pid, ecus, saved):
        d = piddb.get_def(pid)
        idx = len(self.channels) + pid
        ch = Channel(pid=pid, ecu=ecus[0], enabled=pid in DEFAULT_ON,
                     color=PALETTE[idx % len(PALETTE)], width=2,
                     priority="High" if pid in DEFAULT_HIGH else "Low" if pid in DEFAULT_LOW else "Normal",
                     min=d.min, max=d.max)
        if pid in DEFAULT_ON:
            ch.color = PALETTE[DEFAULT_ON.index(pid)]
        if saved:
            for k in ("enabled", "color", "width", "priority", "min", "max"):
                if k in saved:
                    setattr(ch, k, saved[k])
            if saved.get("ecu") in ecus:
                ch.ecu = saved["ecu"]
        return ch

    def _load_channels_from_cfg(self):
        saved = self.cfg.get("pids", {})
        items = sorted(saved.items(), key=lambda kv: kv[1].get("order", 999))
        self.channels = [self._make_channel(int(k, 16), [v.get("ecu", 0x7E8)], v) for k, v in items]
        self._channels_changed(save=False)

    def _update_hint(self):
        if not self.channels:
            t = "Connect, then click <b>Scan PIDs</b> to list everything the car can report."
        else:
            n = sum(c.enabled for c in self.channels)
            t = (f"<b>{len(self.channels)}</b> PIDs, <b>{n}</b> shown. Tick the ones you want, "
                 "click a color to change it, then <b>▶ Start reading</b> and open the Live tab.")
        self.pid_hint.setText(t)

    def _populate_pid_table(self):
        self._building = True
        t = self.pid_table
        t.setRowCount(len(self.channels))
        imp = self._imperial()
        for r, ch in enumerate(self.channels):
            d = ch.d
            it = QtWidgets.QTableWidgetItem()
            it.setFlags(QtCore.Qt.ItemIsUserCheckable | QtCore.Qt.ItemIsEnabled | QtCore.Qt.ItemIsSelectable)
            it.setCheckState(QtCore.Qt.Checked if ch.enabled else QtCore.Qt.Unchecked)
            t.setItem(r, 0, it)
            for col, text in ((1, f"0x{ch.pid:02X}"), (2, d.name),
                              (3, piddb.unit_label(d.unit, imp)), (9, ecu_name(ch.ecu))):
                x = QtWidgets.QTableWidgetItem(text)
                x.setFlags(QtCore.Qt.ItemIsEnabled | QtCore.Qt.ItemIsSelectable)
                t.setItem(r, col, x)
            for col, val in ((4, ch.min), (5, ch.max)):
                t.setItem(r, col, QtWidgets.QTableWidgetItem(f"{round(piddb.to_display(d.unit, val, imp), 3):g}"))
            cb = QtWidgets.QPushButton()
            cb.setStyleSheet(f"background:{ch.color}; border:1px solid #444; min-width:40px;")
            cb.clicked.connect(lambda _=False, c=ch: self._pick_color(c))
            t.setCellWidget(r, 6, cb)
            sp = QtWidgets.QSpinBox(minimum=1, maximum=8, value=int(ch.width), suffix=" px")
            sp.valueChanged.connect(lambda v, c=ch: self._set_attr(c, "width", v))
            t.setCellWidget(r, 7, sp)
            pc = QtWidgets.QComboBox()
            pc.addItems(list(PRIORITIES))
            pc.setCurrentText(ch.priority)
            pc.currentTextChanged.connect(lambda v, c=ch: self._set_attr(c, "priority", v))
            t.setCellWidget(r, 8, pc)
        self._building = False

    def _pid_item_changed(self, item):
        if self._building:
            return
        ch = self.channels[item.row()]
        col = item.column()
        if col == 0:
            ch.enabled = item.checkState() == QtCore.Qt.Checked
        elif col in (4, 5):
            try:
                v = piddb.from_display(ch.d.unit, float(item.text()), self._imperial())
                setattr(ch, "min" if col == 4 else "max", v)
            except ValueError:
                pass
            if ch.max <= ch.min:
                ch.max = ch.min + 1
        self._channels_changed(table=col not in (0,))

    def _set_attr(self, ch, k, v):
        setattr(ch, k, v)
        self._channels_changed(table=False)

    def _pick_color(self, ch):
        c = QtWidgets.QColorDialog.getColor(QtGui.QColor(ch.color), self, "Line color")
        if c.isValid():
            ch.color = c.name()
            self._channels_changed()

    def _move(self, step):
        r = self.pid_table.currentRow()
        if r < 0:
            return
        n = 0 if step == -999 else max(0, min(len(self.channels) - 1, r + step))
        ch = self.channels.pop(r)
        self.channels.insert(n, ch)
        self._channels_changed()
        self.pid_table.selectRow(n)

    def _check_all(self, on):
        for c in self.channels:
            c.enabled = on
        self._channels_changed()

    def _reset_colors(self):
        for i, c in enumerate(self.channels):
            c.color = PALETTE[i % len(PALETTE)]
        self._channels_changed()

    def _channels_changed(self, save=True, table=True):
        if table:
            row = self.pid_table.currentRow()
            self._populate_pid_table()
            if row >= 0:
                self.pid_table.selectRow(row)
        self._update_hint()
        self._rebuild_live()
        if self.session:
            self.session.set_entries([(c.pid, c.ecu, c.priority) for c in self.channels if c.enabled])
        if save:
            self._save_config()

    # ======================================================================
    # Live view
    # ======================================================================
    def _imperial(self):
        return self.units.currentText() == "Imperial"

    def _units_changed(self):
        self._channels_changed()

    def _enabled(self):
        return [c for c in self.channels if c.enabled]

    def _rebuild_live(self):
        chans = self._enabled()
        imp = self._imperial()
        lt = self.live_table
        lt.setRowCount(len(chans))
        for r, c in enumerate(chans):
            name = QtWidgets.QTableWidgetItem(c.d.name)
            name.setForeground(QtGui.QColor(c.color))
            lt.setItem(r, 0, name)
            lt.setItem(r, 2, QtWidgets.QTableWidgetItem(piddb.unit_label(c.d.unit, imp)))
            for col in (1, 3, 4):
                it = QtWidgets.QTableWidgetItem("")
                it.setTextAlignment(QtCore.Qt.AlignRight | QtCore.Qt.AlignVCenter)
                lt.setItem(r, col, it)

        self.glw.clear()
        self.curves = {}
        self.plots = []
        win = self.window_cb.currentData()
        overlay = self.view_cb.currentIndex() == 1
        if not chans:
            self.glw.setMinimumHeight(100)
            return
        if overlay:
            p = self.glw.addPlot(row=0, col=0)
            p.addLegend(offset=(10, 10))
            p.showGrid(x=True, y=True, alpha=0.25)
            p.setLabel("left", "% of each PID's Min–Max range")
            p.setLabel("bottom", "seconds")
            p.setXRange(-win, 0, padding=0)
            p.setYRange(0, 100, padding=0.02)
            if self.autoscale.isChecked():
                p.enableAutoRange(axis="y")
            for c in chans:
                curve = p.plot(pen=pg.mkPen(c.color, width=c.width), clipToView=True,
                               autoDownsample=True, downsampleMethod="peak", name=f"{c.d.name} ({piddb.unit_label(c.d.unit, imp)})")
                self.curves[c.pid] = (curve, c, p)
            self.plots = [p]
            self.glw.setMinimumHeight(300)
        else:
            first = None
            for i, c in enumerate(chans):
                p = self.glw.addPlot(row=i, col=0)
                unit = piddb.unit_label(c.d.unit, imp)
                p.setTitle(f"<span style='color:{c.color}'>{c.d.name}</span>"
                           f"<span style='color:#999'>  {unit}</span>", size="9pt", justify="left")
                p.showGrid(x=True, y=True, alpha=0.25)
                p.getAxis("left").setWidth(55)
                if first is None:
                    first = p
                    p.setXRange(-win, 0, padding=0)
                else:
                    p.setXLink(first)
                if i < len(chans) - 1:
                    p.getAxis("bottom").setStyle(showValues=False)
                else:
                    p.setLabel("bottom", "seconds")
                p.disableAutoRange(axis="x")
                if self.autoscale.isChecked():
                    p.enableAutoRange(axis="y")
                else:
                    lo = piddb.to_display(c.d.unit, c.min, imp)
                    hi = piddb.to_display(c.d.unit, c.max, imp)
                    p.setYRange(lo, hi, padding=0.03)
                curve = p.plot(pen=pg.mkPen(c.color, width=c.width), clipToView=True,
                               autoDownsample=True, downsampleMethod="peak")
                self.curves[c.pid] = (curve, c, p)
                self.plots.append(p)
            self.glw.setMinimumHeight(max(300, len(chans) * 140))
        self._update_curves(force=True)

    def _clear_data(self):
        self.buffers.clear()
        self.vstats.clear()
        self.latest.clear()
        for curve, _, _ in self.curves.values():
            curve.setData([], [])

    def _reset_minmax(self):
        for st in self.vstats.values():
            st[1] = st[2] = st[0]

    def _update_curves(self, force=False):
        if not self.session or (self.pause_btn.isChecked() and not force):
            return
        now = self.session.now()
        win = self.window_cb.currentData()
        imp = self._imperial()
        overlay = self.view_cb.currentIndex() == 1
        for pid, (curve, c, p) in self.curves.items():
            buf = self.buffers.get(pid)
            if not buf or not buf[0]:
                curve.setData([], [])
                continue
            ta = np.fromiter(buf[0], float, len(buf[0]))
            va = np.fromiter(buf[1], float, len(buf[1]))
            i = int(np.searchsorted(ta, now - win - 1))
            x = ta[i:] - now
            y = va[i:]
            if imp and c.d.unit in piddb.IMPERIAL:
                _, s, o = piddb.IMPERIAL[c.d.unit]
                y = y * s + o
            if overlay:
                lo = piddb.to_display(c.d.unit, c.min, imp)
                hi = piddb.to_display(c.d.unit, c.max, imp)
                y = (y - lo) / (hi - lo) * 100
            curve.setData(x, y)
        if self.plots:
            self.plots[0].setXRange(-win, 0, padding=0)

    def _update_live_table(self):
        imp = self._imperial()
        for r, c in enumerate(self._enabled()):
            st = self.vstats.get(c.pid)
            if not st:
                continue
            for col, val in ((1, st[0]), (3, st[1]), (4, st[2])):
                it = self.live_table.item(r, col)
                if it:
                    it.setText(fmt(piddb.to_display(c.d.unit, val, imp)))

    # ======================================================================
    # Main tick
    # ======================================================================
    def _tick(self):
        if self.scan_result is not None:
            r, self.scan_result = self.scan_result, None
            self._scan_done(r)
        if not self.session:
            return
        s = self.session
        got = False
        for _ in range(5000):
            try:
                t, pid, val = s.samples.get_nowait()
            except queue.Empty:
                break
            got = True
            b = self.buffers.get(pid)
            if b is None:
                b = self.buffers[pid] = (deque(maxlen=MAX_POINTS), deque(maxlen=MAX_POINTS))
            b[0].append(t)
            b[1].append(val)
            st = self.vstats.get(pid)
            if st is None:
                self.vstats[pid] = [val, val, val]
            else:
                st[0] = val
                st[1] = min(st[1], val)
                st[2] = max(st[2], val)
            self.latest[pid] = val
        if got and self.csv_writer:
            self._write_csv_row(s.now())
        while True:
            try:
                self.statusBar().showMessage(s.errors.get_nowait(), 6000)
            except queue.Empty:
                break
        if self.tabs.currentIndex() == 1:
            self._update_curves()
        self._tick_n += 1
        if self._tick_n % 4 == 0:
            self._update_live_table()
            self._update_status()

    def _update_status(self):
        s = self.session
        now = time.monotonic()
        t0, f0, r0 = self._rate_mark
        frames = s.monitor.total
        resp = s.stats["responses"]
        if now - t0 >= 1.0:
            self._rates = ((frames - f0) / (now - t0), (resp - r0) / (now - t0))
            self._rate_mark = (now, frames, resp)
        parts = [f"<b>Connected</b> ({self.iface.currentText().split(' ')[0]})",
                 f"bus {self._rates[0]:.0f} frames/s"]
        if s.polling:
            parts.append(f"OBD {self._rates[1]:.0f} replies/s, {s.stats['timeouts']} timeouts")
        if self.csv_writer:
            parts.append("<span style='color:#e33'>● CSV</span>")
        if s._raw_logger is not None:
            parts.append("<span style='color:#e33'>● RAW</span>")
        self.status.setText("  |  ".join(parts))

    # ======================================================================
    # Polling and logging
    # ======================================================================
    def _toggle_poll(self):
        s = self.session
        if not s:
            return
        if s.polling:
            s.stop_polling()
            self.poll_btn.setText("▶ Start reading")
            return
        if not self._enabled():
            QtWidgets.QMessageBox.information(self, APP, "Tick at least one PID on the PIDs tab first.")
            return
        s.set_entries([(c.pid, c.ecu, c.priority) for c in self._enabled()])
        s.start_polling()
        self.poll_btn.setText("■ Stop reading")
        self.tabs.setCurrentIndex(1)

    def _default_name(self, prefix, ext):
        folder = self.cfg.get("log_dir") or os.path.expanduser("~")
        return os.path.join(folder, time.strftime(f"{prefix}_%Y%m%d_%H%M%S.{ext}"))

    def _toggle_csv(self):
        if self.csv_file:
            self.csv_file.close()
            self.csv_file = self.csv_writer = None
            self.csv_btn.setText("● Log PIDs (CSV)")
            return
        chans = self._enabled()
        if not chans:
            QtWidgets.QMessageBox.information(self, APP, "Tick at least one PID first.")
            return
        path, _ = QtWidgets.QFileDialog.getSaveFileName(
            self, "Log PIDs to CSV", self._default_name("obd", "csv"), "CSV (*.csv)")
        if not path:
            return
        self.cfg["log_dir"] = os.path.dirname(path)
        self.csv_file = open(path, "w", newline="", encoding="utf-8")
        self.csv_writer = csv.writer(self.csv_file)
        self.csv_cols = [(c.pid, c.d.unit) for c in chans]
        self.csv_imperial = self._imperial()
        self.csv_writer.writerow(["time_s", "clock"] + [
            f"{c.d.name} ({piddb.unit_label(c.d.unit, self.csv_imperial)})" for c in chans])
        self.csv_last_flush = time.monotonic()
        self.csv_btn.setText("■ Stop CSV log")
        if self.session and not self.session.polling:
            self._toggle_poll()

    def _write_csv_row(self, t):
        row = [f"{t:.3f}", time.strftime("%H:%M:%S")]
        for pid, unit in self.csv_cols:
            v = self.latest.get(pid)
            row.append("" if v is None else fmt(piddb.to_display(unit, v, self.csv_imperial)))
        self.csv_writer.writerow(row)
        if time.monotonic() - self.csv_last_flush > 1:
            self.csv_file.flush()
            self.csv_last_flush = time.monotonic()

    def _toggle_raw(self):
        s = self.session
        if not s:
            return
        if s._raw_logger is not None:
            s.stop_raw_log()
            self.raw_btn.setText("● Log raw CAN")
            return
        path, flt = QtWidgets.QFileDialog.getSaveFileName(
            self, "Log raw CAN frames", self._default_name("can", "log"),
            "candump log (*.log);;Vector ASC (*.asc);;Vector BLF (*.blf);;CSV (*.csv)")
        if not path:
            return
        if not os.path.splitext(path)[1]:
            path += "." + flt.split("*.")[1].rstrip(")")
        self.cfg["log_dir"] = os.path.dirname(path)
        try:
            s.start_raw_log(path)
        except Exception as e:
            QtWidgets.QMessageBox.warning(self, APP, f"Could not start raw log:\n{e}")
            return
        self.raw_btn.setText("■ Stop raw log")

    # ======================================================================
    # Bus monitor
    # ======================================================================
    def _refresh_monitor(self):
        if (self.tabs.currentIndex() != 2 or not self.session or self.mon_pause.isChecked()):
            return
        now = self.session.now()
        total, ids = self.session.monitor.snapshot()
        flt = self.mon_filter.text().strip().upper().replace("0X", "")
        rows = []
        for (arb, ext), rec in sorted(ids.items()):
            sid = f"{arb:08X}" if ext else f"{arb:03X}"
            if flt and flt not in sid:
                continue
            rows.append((sid, ext, rec))
        self.mon_count.setText(f"{len(ids)} IDs, {total} frames")
        t = self.mon_table
        t.setUpdatesEnabled(False)
        t.setRowCount(len(rows))
        hl = self.mon_hl.value()
        hl_brush = QtGui.QBrush(QtGui.QColor("#ffb000"))
        hl_fg = QtGui.QBrush(QtGui.QColor("#000"))
        for r, (sid, ext, rec) in enumerate(rows):
            data = rec["data"]
            age = now - rec["last"]
            vals = [sid, ("Ext" if ext else "Std") + (" FD" if rec["fd"] else ""), str(len(data))]
            vals += [f"{data[i]:02X}" if i < len(data) else "" for i in range(8)]
            vals += [" ".join(f"{b:02X}" for b in data[8:]), str(rec["count"]),
                     f"{1 / rec['period']:.1f}" if rec["period"] > 0 else "",
                     f"{age:.1f}"]
            for col, text in enumerate(vals):
                it = t.item(r, col)
                if it is None:
                    it = QtWidgets.QTableWidgetItem()
                    t.setItem(r, col, it)
                it.setText(text)
                if 3 <= col < 11:
                    i = col - 3
                    if i < len(data) and now - rec["changed"][i] < hl and rec["count"] > 1:
                        it.setBackground(hl_brush)
                        it.setForeground(hl_fg)
                    else:
                        it.setData(QtCore.Qt.BackgroundRole, None)
                        it.setData(QtCore.Qt.ForegroundRole, None)
            stale = age > 2
            t.item(r, 0).setForeground(QtGui.QColor("#888") if stale else QtGui.QColor())
        t.setUpdatesEnabled(True)

    # ======================================================================
    # Config
    # ======================================================================
    @staticmethod
    def _read_json(path):
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def _pid_cfg(self):
        out = {}
        for i, c in enumerate(self.channels):
            d = asdict(c)
            d.pop("pid")
            d["order"] = i
            out[f"0x{c.pid:02X}"] = d
        return out

    def _save_config(self):
        self.cfg.update({
            "interface": self.iface.currentText(), "port": self.port.currentText(),
            "bitrate": self.bitrate.currentText(), "units": self.units.currentText(),
            "window_idx": self.window_cb.currentIndex(), "view_idx": self.view_cb.currentIndex(),
        })
        if self.channels:
            self.cfg["pids"] = self._pid_cfg()
        try:
            with open(CONFIG_PATH, "w", encoding="utf-8") as f:
                json.dump(self.cfg, f, indent=1)
        except Exception:
            pass

    def _save_layout(self):
        path, _ = QtWidgets.QFileDialog.getSaveFileName(
            self, "Save layout", os.path.expanduser("~/obd_layout.json"), "Layout (*.json)")
        if path:
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"pids": self._pid_cfg()}, f, indent=1)

    def _load_layout(self):
        path, _ = QtWidgets.QFileDialog.getOpenFileName(
            self, "Load layout", os.path.expanduser("~"), "Layout (*.json)")
        if not path:
            return
        data = self._read_json(path)
        if not data or "pids" not in data:
            QtWidgets.QMessageBox.warning(self, APP, "Not a layout file.")
            return
        saved = data["pids"]
        have = {c.pid: c for c in self.channels}
        new = []
        for k, v in sorted(saved.items(), key=lambda kv: kv[1].get("order", 999)):
            pid = int(k, 16)
            ecus = [have[pid].ecu] if pid in have else [v.get("ecu", 0x7E8)]
            new.append(self._make_channel(pid, ecus, v))
        new += [c for c in self.channels if f"0x{c.pid:02X}" not in saved]
        self.channels = new
        self._channels_changed()

    def closeEvent(self, e):
        self._save_config()
        self._disconnect()
        super().closeEvent(e)


def main():
    pg.setConfigOptions(antialias=True, background="#111", foreground="#ccc")
    app = QtWidgets.QApplication(sys.argv)
    app.setApplicationName(APP)
    app.setStyle("Fusion")
    w = MainWindow()
    w.show()
    sys.exit(app.exec())
