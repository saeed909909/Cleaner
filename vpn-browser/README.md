# VPN Browser (Android)

A small Android browser that sends **all of its traffic through a proxy server**
(SOCKS5 or HTTP). Only this app's browser goes through the proxy; the rest of the phone is unaffected.
No VPN permission is needed.

- **Fail-closed:** nothing loads until the proxy is applied, and there is no
  direct-connection fallback. If the proxy is down, pages fail to load.
- With SOCKS5, DNS lookups also go through the proxy.
- The **IP** button opens ifconfig.me so you can confirm the proxy server's IP is shown.

## Get the APK

1. Push to GitHub. The **Build VPN Browser APK** workflow runs automatically
   (you can also start it by hand from the *Actions* tab).
2. Open the finished run → *Artifacts* → download `vpn-browser-apk` and unzip it.
3. Copy `app-debug.apk` to your phone and install it (allow "install unknown apps").

## Use

Tap **⚙**, choose SOCKS5 or HTTP, then enter the server and port, plus a username and password
if needed. Tap **Save & connect**.

Notes:
- Username/password only works with **HTTP** proxies. Android's WebView can't send
  SOCKS5 credentials, so a SOCKS5 server must allow connections without a login.
- To use it with an SSH server: `ssh -D 1080 user@server`. On a phone that runs in
  Termux, so use host `127.0.0.1`, port `1080`, type SOCKS5.
- The phone needs an up-to-date "Android System WebView".
