# OBD Scope

A PC app for your **CANable 2.0 / DSD TECH SH-C31A** adapter. It does four things:

1. **Scan PIDs**: asks the car which OBD-II values it can report.
2. **Choose and style**: tick the PIDs you want, set each one's color, line
   thickness, graph range, list order and poll rate (High / Normal / Low).
3. **Watch live**: numbers (with min/max) and graphs, stacked one per PID or
   overlaid on one graph. Metric or imperial units.
4. **Log and sniff**: save PID values to CSV (opens in Excel), record every raw
   CAN frame to a file, and watch all bus traffic live with changing bytes
   highlighted (the *Bus monitor* tab).

There is also a **Simulator** adapter choice, so you can try everything
without the car.

Your layout (which PIDs, colors, order and so on) is saved automatically and
comes back next time. You can also *Save layout…* to a file and load it later.

---

## Install on Windows

1. Install **Python 3.10 or newer** from python.org. On the first installer
   screen, tick **"Add python.exe to PATH"**.
2. Put this `obd-scope` folder anywhere, for example on your Desktop.
3. Double-click **`Start OBD Scope.bat`**. The first run installs what it needs
   (about a minute); after that it opens straight away.

On Mac or Linux:

```
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python run.py
```

## Adapter firmware: which "Adapter" to pick

The SH-C31A can run one of two firmwares. Plug it in and look in
**Device Manager**:

| What you see | Firmware | Pick in the app | Port / channel |
|---|---|---|---|
| A USB device such as *candleLight* or *canable gs_usb* (no COM port) | candleLight | **gs_usb** | `0` |
| **Ports (COM & LPT) → USB Serial Device (COMx)** | slcan | **slcan** | that `COMx` |

**gs_usb on Windows:** Windows 10/11 normally installs the right driver by
itself. If the app says it can't find the device, install the **WinUSB** driver
with **Zadig** (zadig.akeo.ie): Options → List All Devices, pick the CANable,
choose *WinUSB*, then click *Install Driver*.

## Using it on the car

1. Plug the adapter into the **OBD-II port** under the dash, and into the laptop.
   Leave the adapter's 120 Ω termination **off**, because the car's bus is
   already terminated.
2. Turn the ignition **on** or start the engine.
3. In the app, choose your adapter, **bitrate 500000**, then **Connect**. It
   scans automatically the first time; **Scan PIDs** runs it again.
4. On the **PIDs** tab, tick what you want and set colors, lines and order.
5. Click **▶ Start reading**. The **Live** tab opens.
6. **● Log PIDs (CSV)** records the ticked PIDs. **● Log raw CAN** records every
   frame. Use `.log` (candump) or `.asc` (Vector), which tools like SavvyCAN
   can open.

**Speed:** the car answers one request at a time, usually about 30–80 replies
per second in total, shared across all ticked PIDs. For faster graphs, tick
fewer PIDs and set the ones you don't need fast (temperatures, fuel level) to
**Low**.

**Bus monitor:** this tab only listens and never sends anything. It shows every
ID on the bus, how often it appears, and which bytes just changed (orange).
This is how you find data that isn't a standard PID, such as boost, oil
pressure, wheel speeds or button presses: watch the bytes while you do
something, and record a raw log to study later. How much broadcast traffic
reaches the OBD port depends on the car. If you only see `7E8`/`7E9` (the
replies to the app's own requests), the car's other traffic isn't routed to
the OBD port's CAN pins.

**Safety:** have someone else watch the laptop while you drive.

## Files

| File | What it is |
|---|---|
| `run.py` | Starts the app |
| `obdscope/pids.py` | PID names, units, ranges and formulas |
| `obdscope/obd.py` | Adapter connection, scanning, polling, sniffer, raw logging |
| `obdscope/gui.py` | The window |
| `obdscope/sim.py` | The fake car used by *Simulator* |
| `~/.obdscope.json` | Your saved settings (created automatically) |
