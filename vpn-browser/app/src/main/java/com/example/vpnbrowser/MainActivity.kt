package com.example.vpnbrowser

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.os.Bundle
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.HttpAuthHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature

/**
 * A minimal browser whose WebView traffic is forced through a proxy
 * (SOCKS5 or HTTP). Nothing loads until the proxy is applied, so pages
 * never leak out over the direct connection ("fail closed").
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var urlInput: EditText
    private lateinit var statusText: TextView
    private lateinit var progress: ProgressBar

    private val prefs by lazy { getSharedPreferences("proxy", Context.MODE_PRIVATE) }
    private var proxyReady = false
    private var pendingUrl: String? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        webView = findViewById(R.id.webView)
        urlInput = findViewById(R.id.urlInput)
        statusText = findViewById(R.id.statusText)
        progress = findViewById(R.id.progress)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = true
            displayZoomControls = false
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme ?: return true
                // Keep http(s) inside the proxied WebView; block other schemes
                // (intent:, market:, etc.) so they can't open outside the tunnel.
                return scheme != "http" && scheme != "https"
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (!urlInput.hasFocus()) urlInput.setText(url)
            }

            // Supplies credentials when an HTTP proxy asks for them.
            override fun onReceivedHttpAuthRequest(
                view: WebView, handler: HttpAuthHandler, host: String, realm: String
            ) {
                val user = prefs.getString("user", "").orEmpty()
                val pass = prefs.getString("pass", "").orEmpty()
                if (user.isNotEmpty() && host.equals(prefs.getString("host", ""), ignoreCase = true)) {
                    handler.proceed(user, pass)
                } else {
                    super.onReceivedHttpAuthRequest(view, handler, host, realm)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }
        }

        urlInput.setOnEditorActionListener { _, actionId, event ->
            val enter = event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (actionId == EditorInfo.IME_ACTION_GO || enter) {
                navigate(urlInput.text.toString())
                true
            } else false
        }

        findViewById<Button>(R.id.ipButton).setOnClickListener { navigate(IP_CHECK_URL) }
        findViewById<Button>(R.id.settingsButton).setOnClickListener { showSettings() }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else finish()
            }
        })

        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            setStatus("This device's WebView doesn't support proxies. Update \"Android System WebView\" from the Play Store.", error = true)
            return
        }

        // Restore only the URL (not WebView state) so nothing loads before the proxy is on.
        pendingUrl = savedInstanceState?.getString("url") ?: HOME_URL

        if (prefs.getString("host", "").isNullOrEmpty()) {
            setStatus("No proxy set. Tap ⚙ to configure. Browsing is blocked until then.", error = true)
            showSettings()
        } else {
            applyProxy()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.url?.let { outState.putString("url", it) }
    }

    private fun navigate(input: String) {
        val text = input.trim()
        if (text.isEmpty()) return
        val url = when {
            text.startsWith("http://") || text.startsWith("https://") -> text
            text.contains('.') && !text.contains(' ') -> "https://$text"
            else -> SEARCH_URL + android.net.Uri.encode(text)
        }
        hideKeyboard()
        urlInput.clearFocus()
        if (proxyReady) {
            webView.loadUrl(url)
        } else {
            pendingUrl = url
            setStatus("Proxy not connected yet. Tap ⚙ to configure.", error = true)
        }
    }

    private fun applyProxy() {
        val host = prefs.getString("host", "").orEmpty().trim()
        val port = prefs.getInt("port", 0)
        val type = prefs.getString("type", TYPE_SOCKS5) ?: TYPE_SOCKS5
        if (host.isEmpty() || port !in 1..65535) {
            proxyReady = false
            setStatus("Proxy settings incomplete. Tap ⚙.", error = true)
            return
        }

        proxyReady = false
        webView.stopLoading()
        setStatus("Applying proxy…", error = false)

        val scheme = if (type == TYPE_HTTP) "http" else "socks5"
        // No ".addDirect()" fallback: if the proxy is down, pages fail
        // instead of silently loading over the normal connection.
        val config = ProxyConfig.Builder()
            .addProxyRule("$scheme://$host:$port")
            .build()

        try {
            ProxyController.getInstance().setProxyOverride(
                config, ContextCompat.getMainExecutor(this)
            ) {
                proxyReady = true
                setStatus("● Proxy on: ${type.uppercase()} $host:$port", error = false)
                val next = pendingUrl ?: webView.url
                pendingUrl = null
                if (next != null) webView.loadUrl(next) else webView.reload()
            }
        } catch (e: Exception) {
            setStatus("Couldn't apply proxy: ${e.message}", error = true)
        }
    }

    private fun showSettings() {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
        }

        val typeGroup = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
        val socks = RadioButton(this).apply { text = "SOCKS5"; id = View.generateViewId() }
        val http = RadioButton(this).apply { text = "HTTP"; id = View.generateViewId() }
        typeGroup.addView(socks)
        typeGroup.addView(http)
        typeGroup.check(if (prefs.getString("type", TYPE_SOCKS5) == TYPE_HTTP) http.id else socks.id)

        fun field(hint: String, value: String, inputType: Int) = EditText(this).apply {
            this.hint = hint
            setText(value)
            this.inputType = inputType
            isSingleLine = true
        }

        val hostField = field("Server (e.g. 203.0.113.5)", prefs.getString("host", "").orEmpty(),
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val portField = field("Port (e.g. 1080)", prefs.getInt("port", 0).takeIf { it > 0 }?.toString().orEmpty(),
            InputType.TYPE_CLASS_NUMBER)
        val userField = field("Username (HTTP proxy only, optional)", prefs.getString("user", "").orEmpty(),
            InputType.TYPE_CLASS_TEXT)
        val passField = field("Password (optional)", prefs.getString("pass", "").orEmpty(),
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)

        layout.addView(typeGroup)
        layout.addView(hostField)
        layout.addView(portField)
        layout.addView(userField)
        layout.addView(passField)

        AlertDialog.Builder(this)
            .setTitle("Proxy server")
            .setView(layout)
            .setPositiveButton("Save & connect") { _, _ ->
                prefs.edit()
                    .putString("type", if (typeGroup.checkedRadioButtonId == http.id) TYPE_HTTP else TYPE_SOCKS5)
                    .putString("host", hostField.text.toString().trim())
                    .putInt("port", portField.text.toString().toIntOrNull() ?: 0)
                    .putString("user", userField.text.toString())
                    .putString("pass", passField.text.toString())
                    .apply()
                applyProxy()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun setStatus(message: String, error: Boolean) {
        statusText.text = message
        statusText.setTextColor(if (error) Color.rgb(0xC6, 0x28, 0x28) else Color.rgb(0x2E, 0x7D, 0x32))
    }

    private fun hideKeyboard() {
        val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        imm.hideSoftInputFromWindow(urlInput.windowToken, 0)
    }

    companion object {
        private const val TYPE_SOCKS5 = "socks5"
        private const val TYPE_HTTP = "http"
        private const val HOME_URL = "https://duckduckgo.com"
        private const val SEARCH_URL = "https://duckduckgo.com/?q="
        private const val IP_CHECK_URL = "https://ifconfig.me"
    }
}
