package app.badbot

import android.Manifest
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.view.Window
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceError
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.URLUtil
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : android.app.Activity() {
    private val preferences by lazy { getSharedPreferences("badbot", Context.MODE_PRIVATE) }
    private val executor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var webView: WebView? = null
    private var pageLoaded = false
    private var baseUrl: String? = null
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingMicrophoneRequest: PermissionRequest? = null
    private var lastFailedUrl: String? = null
    private val messageNotificationIds = mutableSetOf<Int>()
    private var activityVisible = false
    private var webViewConnected = false
    private var serviceRequested = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Debug builds can be inspected from chrome://inspect; release builds cannot.
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        configureWindow(window)
        createNotificationChannel()
        val saved = preferences.getString(SERVER_URL_KEY, null)
        if (saved.isNullOrBlank()) showServerChooser(null) else connect(saved)
        handleNotificationIntent(intent)
    }

    private fun configureWindow(window: Window) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
    }

    /** The view behind the system bars; its padding is the bar area and shows through the transparent bars. */
    private var barBackdrop: View? = null

    /** The chooser's address field while the chooser is on screen. */
    private var chooserInput: EditText? = null

    private fun color(id: Int): Int = getColor(id)

    /**
     * Paints the status-bar band [top] and the navigation-bar band [bottom] of the backdrop's padding,
     * and picks dark or light icons for each so they stay readable.
     */
    private fun applyBarColors(top: Int, bottom: Int = top) {
        barBackdrop?.background = BarsDrawable(top, bottom)
        window.decorView.setBackgroundColor(bottom)
        // Without this, three-button navigation lays a near-opaque white scrim over a light bar.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = isLight(top)
            isAppearanceLightNavigationBars = isLight(bottom)
        }
    }

    private fun isLight(value: Int): Boolean = androidx.core.graphics.ColorUtils.calculateLuminance(value) > 0.5

    /** Top colour above the backdrop's top padding, bottom colour below it; the content covers the rest. */
    private inner class BarsDrawable(private val top: Int, private val bottom: Int) : android.graphics.drawable.Drawable() {
        private val paint = android.graphics.Paint()

        override fun draw(canvas: android.graphics.Canvas) {
            val box = bounds
            val split = box.top + (barBackdrop?.paddingTop ?: 0)
            paint.color = bottom
            canvas.drawRect(box.left.toFloat(), split.toFloat(), box.right.toFloat(), box.bottom.toFloat(), paint)
            paint.color = top
            canvas.drawRect(box.left.toFloat(), box.top.toFloat(), box.right.toFloat(), split.toFloat(), paint)
        }

        override fun setAlpha(alpha: Int) = Unit
        override fun setColorFilter(filter: android.graphics.ColorFilter?) = Unit
        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = android.graphics.PixelFormat.OPAQUE
    }

    private fun parseCssColor(value: String): Int? {
        val hex = value.trim().removePrefix("#")
        if (hex.length != 6) return null
        return hex.toLongOrNull(16)?.let { (0xFF000000 or it).toInt() }
    }

    private fun roundedBackground(fill: Int, radius: Float, stroke: Int? = null): GradientDrawable {
        return GradientDrawable().apply {
            setColor(fill)
            cornerRadius = dp(radius).toFloat()
            if (stroke != null) setStroke(dp(1), stroke)
        }
    }

    private fun showServerChooser(error: String?, initialUrl: String? = baseUrl) {
        stopConnectionService()
        webViewConnected = false
        pageLoaded = false
        webView?.destroy()
        webView = null
        val scroll = android.widget.ScrollView(this).apply {
            isFillViewport = true
            setBackgroundColor(color(R.color.badbot_surface))
            overScrollMode = View.OVER_SCROLL_NEVER
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(96), dp(24), dp(28))
        }
        barBackdrop = scroll
        applyBarColors(color(R.color.badbot_surface))
        val title = TextView(this).apply {
            text = "连接 BadBot"
            setTextColor(color(R.color.badbot_text))
            textSize = 26f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        }
        val hint = TextView(this).apply {
            text = "输入你的服务器地址"
            setTextColor(color(R.color.badbot_muted))
            textSize = 15f
            setPadding(0, dp(6), 0, dp(28))
        }
        val input = EditText(this).apply {
            setHint("https://badbot.example.com")
            setSingleLine(true)
            setTextColor(color(R.color.badbot_text))
            setHintTextColor(color(R.color.badbot_muted))
            setTextSize(16f)
            setPadding(dp(16), 0, dp(16), 0)
            background = roundedBackground(color(R.color.badbot_field), 14f, color(R.color.badbot_line))
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_GO
            setText(initialUrl.orEmpty())
            setSelection(text.length)
        }
        val connect = Button(this).apply {
            text = "连接"
            isAllCaps = false
            setTextSize(16f)
            setTextColor(color(R.color.badbot_on_accent))
            background = roundedBackground(color(R.color.badbot_accent), 14f)
            stateListAnimator = null
        }
        val message = TextView(this).apply {
            setTextColor(color(R.color.badbot_error))
            text = error.orEmpty()
            textSize = 14f
            setPadding(0, dp(12), 0, 0)
            visibility = if (error.isNullOrBlank()) View.GONE else View.VISIBLE
        }
        chooserInput = input
        root.addView(title, LinearLayout.LayoutParams(-1, -2))
        root.addView(hint, LinearLayout.LayoutParams(-1, -2))
        root.addView(input, LinearLayout.LayoutParams(-1, dp(52)))
        root.addView(connect, LinearLayout.LayoutParams(-1, dp(52)).apply { topMargin = dp(12) })
        root.addView(message, LinearLayout.LayoutParams(-1, -2))
        scroll.addView(root, android.widget.FrameLayout.LayoutParams(-1, -2))
        applyInsets(scroll)
        setContentView(scroll)
        input.setOnEditorActionListener { _, _, _ -> connect.performClick(); true }
        connect.setOnClickListener {
            val candidate = input.text.toString().trim()
            val validation = validateServerUrl(candidate)
            if (validation == null) {
                message.visibility = View.VISIBLE
                message.text = "请输入 HTTPS 地址（本机或局域网可使用 HTTP）"
                return@setOnClickListener
            }
            connect.isEnabled = false
            message.setTextColor(color(R.color.badbot_muted))
            message.visibility = View.VISIBLE
            message.text = "正在检查服务器…"
            checkHealth(validation) { ok, detail ->
                connect.isEnabled = true
                if (ok) {
                    preferences.edit().putString(SERVER_URL_KEY, validation).apply()
                    connect(validation)
                } else {
                    message.setTextColor(color(R.color.badbot_error))
                    message.text = detail
                }
            }
        }
        // An empty field is the only thing to do here, so the keyboard comes up with it; a prefilled
        // address (更换服务器) keeps the keyboard down until the owner taps.
        if (initialUrl.isNullOrBlank()) {
            input.requestFocus()
            window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE)
        } else {
            root.isFocusableInTouchMode = true
            root.requestFocus()
        }
    }

    private fun connect(url: String) {
        val normalized = url.trimEnd('/')
        if (validateServerUrl(normalized) == null) {
            showServerChooser("服务器地址格式不正确")
            return
        }
        baseUrl = normalized
        chooserInput = null
        val view = WebView(this)
        webView = view
        pageLoaded = false
        webViewConnected = false
        view.setBackgroundColor(Color.TRANSPARENT)
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.settings.mediaPlaybackRequiresUserGesture = false
        view.settings.allowFileAccess = false
        view.settings.allowContentAccess = true
        view.settings.setSupportMultipleWindows(false)
        CookieManager.getInstance().setAcceptCookie(true)
        view.addJavascriptInterface(AndroidBridge(), "pibotAndroid")
        view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                pageLoaded = true
                view.evaluateJavascript(BAR_COLOR_WATCH, null)
                askNotificationPermissionOnce()
                startConnectionServiceIfReady()
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                return handleNavigation(request.url)
            }

            @Deprecated("Deprecated in API 24")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean = handleNavigation(Uri.parse(url))

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    lastFailedUrl = request.url.toString()
                    showOfflinePage()
                }
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = callback
                val open = params.createIntent().apply {
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                startActivityForResult(Intent.createChooser(open, "选择文件"), FILE_REQUEST)
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                mainHandler.post {
                    if (!isOurOrigin(Uri.parse(request.origin.toString()))) {
                        request.deny()
                        return@post
                    }
                    if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) &&
                        ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
                    ) {
                        pendingMicrophoneRequest = request
                        ActivityCompat.requestPermissions(this@MainActivity, arrayOf(Manifest.permission.RECORD_AUDIO), AUDIO_REQUEST)
                    } else {
                        request.grant(request.resources)
                    }
                }
            }

        }
        view.setDownloadListener { downloadUrl, userAgent, contentDisposition, mimeType, _ ->
            val filename = URLUtil.guessFileName(downloadUrl, contentDisposition, mimeType)
            val request = DownloadManager.Request(Uri.parse(downloadUrl)).apply {
                setMimeType(mimeType)
                addRequestHeader("Cookie", CookieManager.getInstance().getCookie(downloadUrl).orEmpty())
                addRequestHeader("User-Agent", userAgent)
                setTitle(filename)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
            }
            getSystemService(DownloadManager::class.java).enqueue(request)
        }
        // WebView ignores its own padding, so the system bar and keyboard insets go on a frame around it.
        val frame = android.widget.FrameLayout(this)
        barBackdrop = frame
        applyBarColors(color(R.color.badbot_surface))
        frame.addView(view, android.widget.FrameLayout.LayoutParams(-1, -1))
        applyInsets(frame)
        setContentView(frame)
        view.loadUrl(normalized)
    }

    private fun handleNavigation(uri: Uri): Boolean {
        if (uri.scheme == "badbot") {
            when (uri.host) {
                "retry" -> lastFailedUrl?.let { webView?.loadUrl(it) }
                "change" -> showServerChooser(null)
            }
            return true
        }
        if (isOurOrigin(uri)) return false
        if (uri.scheme == "http" || uri.scheme == "https") startActivity(Intent(Intent.ACTION_VIEW, uri))
        return true
    }

    private fun showOfflinePage() {
        // Same surface, ink and accent as the native chooser (res/values*/colors.xml).
        val html = """
            <meta name="viewport" content="width=device-width, initial-scale=1" />
            <style>
              :root{color-scheme:light dark;--bg:#fff;--fg:#1c1c1e;--muted:#6e6e73;--btn:#f4f4f5;--accent:#126fd4}
              @media (prefers-color-scheme: dark){:root{--bg:#0f151b;--fg:#fff;--muted:#9aa4ae;--btn:#1c242c;--accent:#1a73d9}}
              *{box-sizing:border-box}
              body{margin:0;min-height:100vh;display:flex;flex-direction:column;justify-content:center;padding:24px;background:var(--bg);color:var(--fg);font-family:sans-serif}
              h2{font-size:22px;line-height:30px;font-weight:600;margin:0 0 6px}p{color:var(--muted);font-size:15px;line-height:22px;margin:0 0 28px}
              button{display:block;width:100%;height:52px;margin:0 0 12px;border:0;border-radius:14px;font-size:16px;background:var(--btn);color:var(--fg)}
              button:active{opacity:.8}button.primary{background:var(--accent);color:#fff}
            </style>
            <h2>连不上服务器</h2><p>检查一下网络，或者服务器是否在运行。</p>
            <button class="primary" onclick="location.href='badbot://retry'">重试</button><button onclick="location.href='badbot://change'">更换服务器</button>
        """.trimIndent()
        webView?.loadDataWithBaseURL(baseUrl, html, "text/html", "UTF-8", null)
    }

    private fun checkHealth(url: String, callback: (Boolean, String) -> Unit) {
        executor.execute {
            var result = false
            var detail = "无法连接服务器，请检查地址和网络"
            try {
                val connection = URL("$url/healthz").openConnection() as HttpURLConnection
                connection.connectTimeout = 5000
                connection.readTimeout = 5000
                connection.requestMethod = "GET"
                result = connection.responseCode in 200..299
                if (!result) detail = "服务器返回错误（${connection.responseCode}）"
                connection.disconnect()
            } catch (_: Exception) {
                // Keep the Chinese error suitable for an offline or unreachable server.
            }
            mainHandler.post { callback(result, detail) }
        }
    }

    private fun validateServerUrl(value: String): String? {
        return try {
            val uri = URI(value)
            if (uri.userInfo != null || uri.host.isNullOrBlank()) return null
            val scheme = uri.scheme?.lowercase(Locale.ROOT)
            if (scheme != "https" && scheme != "http") return null
            if (scheme == "http" && !isPrivateHost(uri.host)) return null
            value.trimEnd('/')
        } catch (_: Exception) {
            null
        }
    }

    private fun isPrivateHost(host: String): Boolean {
        val lower = host.lowercase(Locale.ROOT).removePrefix("[").removeSuffix("]")
        if (lower == "localhost" || lower == "::1") return true
        val parts = lower.split('.')
        if (parts.size != 4) return false
        val octets = parts.mapNotNull { it.toIntOrNull() }
        if (octets.size != 4 || octets.any { it !in 0..255 }) return false
        val a = octets[0]
        val b = octets[1]
        return a == 10 || a == 127 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254)
    }

    private fun isOurOrigin(uri: Uri): Boolean {
        val origin = baseUrl?.let { Uri.parse(it) } ?: return false
        return uri.scheme == origin.scheme && uri.host.equals(origin.host, ignoreCase = true) && uri.portOrDefault() == origin.portOrDefault()
    }

    private fun Uri.portOrDefault(): Int = if (port != -1) port else if (scheme == "https") 443 else 80

    private fun applyInsets(view: View) {
        val left = view.paddingLeft
        val top = view.paddingTop
        val right = view.paddingRight
        val bottom = view.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(view) { target, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            target.setPadding(left + bars.left, top + bars.top, right + bars.right, bottom + bars.bottom)
            // Consumed here: passed on, the WebView reports them again as env(safe-area-inset-*) and the page
            // pads a second status-bar height on notched phones.
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(view)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_REQUEST) return
        val callback = pendingFileCallback ?: return
        pendingFileCallback = null
        val results = if (resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            when {
                clip != null -> Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
                data.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        callback.onReceiveValue(results)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == AUDIO_REQUEST) {
            val request = pendingMicrophoneRequest
            pendingMicrophoneRequest = null
            if (request != null) {
                if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
            }
        }
    }

    override fun onBackPressed() {
        val view = webView
        val saved = preferences.getString(SERVER_URL_KEY, null)
        when {
            view?.canGoBack() == true -> view.goBack()
            // Back out of 更换服务器 returns to the server already in use.
            view == null && !saved.isNullOrBlank() -> connect(saved)
            else -> {
                stopConnectionService()
                super.onBackPressed()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        activityVisible = true
        startConnectionServiceIfReady()
    }

    override fun onDestroy() {
        if (isFinishing) stopConnectionService()
        super.onDestroy()
    }

    override fun onPause() {
        activityVisible = false
        CookieManager.getInstance().flush()
        super.onPause()
    }

    // uiMode is in the manifest's configChanges so a theme switch does not reload the page (the WebView
    // follows prefers-color-scheme live). The native chooser has no such link, so it is redrawn,
    // keeping what was typed.
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        val typed = chooserInput?.text?.toString()
        if (webView == null && typed != null) showServerChooser(null, typed)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleNotificationIntent(intent)
    }

    private fun handleNotificationIntent(intent: Intent) {
        val path = intent.getStringExtra(NOTIFICATION_PATH) ?: return
        val view = webView
        if (view == null || !pageLoaded) {
            baseUrl?.let { viewBase -> mainHandler.post { webView?.loadUrl("$viewBase${if (path.startsWith('/')) path else "/$path"}") } }
            return
        }
        val quoted = org.json.JSONObject.quote(path)
        view.evaluateJavascript("window.dispatchEvent(new CustomEvent('pibotAndroidNavigate',{detail:$quoted}))", null)
    }

    // The web only notifies when notificationsEnabled() is true, so the app asks up front, once, after the
    // first page of the server has loaded (Android 13+ needs the runtime permission).
    private fun askNotificationPermissionOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        if (preferences.getBoolean(NOTIFICATION_ASKED_KEY, false)) return
        preferences.edit().putBoolean(NOTIFICATION_ASKED_KEY, true).apply()
        ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "消息", NotificationManager.IMPORTANCE_DEFAULT),
            )
        }
    }

    private fun startConnectionServiceIfReady() {
        if (!activityVisible || !pageLoaded || !webViewConnected || !backgroundEnabled() || serviceRequested) return
        requestBatteryOptimizationExemptionOnce()
        serviceRequested = true
        try {
            ContextCompat.startForegroundService(this, Intent(this, ConnectionService::class.java))
        } catch (_: RuntimeException) {
            serviceRequested = false
        }
    }

    private fun stopConnectionService() {
        serviceRequested = false
        stopService(Intent(this, ConnectionService::class.java))
    }

    private fun backgroundEnabled(): Boolean = preferences.getBoolean(BACKGROUND_ENABLED_KEY, true)

    private fun requestBatteryOptimizationExemptionOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        val power = getSystemService(PowerManager::class.java)
        if (power.isIgnoringBatteryOptimizations(packageName) || preferences.getBoolean(BATTERY_ASKED_KEY, false)) return
        preferences.edit().putBoolean(BATTERY_ASKED_KEY, true).apply()
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: RuntimeException) {
            // Some ROMs do not expose this system page; the one-time prompt is still consumed.
        }
    }

    private inner class AndroidBridge {
        @JavascriptInterface fun isAndroid(): Boolean = true

        @JavascriptInterface fun notify(json: String) {
            mainHandler.post { notifyFromJson(json) }
        }

        private fun notifyFromJson(json: String) {
            val value = try { org.json.JSONObject(json) } catch (_: Exception) { return }
            val title = value.optString("title", "BadBot")
            val body = value.optString("body", "")
            val path = value.optString("conversationPath", value.optString("path", "/"))
            val tag = value.optString("tag", path)
            val tap = PendingIntent.getActivity(this@MainActivity, tag.hashCode(), Intent(this@MainActivity, MainActivity::class.java).putExtra(NOTIFICATION_PATH, path).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = androidx.core.app.NotificationCompat.Builder(this@MainActivity, CHANNEL_ID)
                .setSmallIcon(app.badbot.R.drawable.ic_notification)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(tap)
                .build()
            val id = tag.hashCode()
            messageNotificationIds += id
            getSystemService(NotificationManager::class.java).notify(id, notification)
        }

        @JavascriptInterface fun setUnread(count: Int) {
            if (count == 0) mainHandler.post {
                val manager = getSystemService(NotificationManager::class.java)
                messageNotificationIds.forEach(manager::cancel)
                messageNotificationIds.clear()
            }
        }

        @JavascriptInterface fun notificationsEnabled(): Boolean {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        }

        @JavascriptInterface fun backgroundEnabled(): Boolean = this@MainActivity.backgroundEnabled()

        @JavascriptInterface fun setBackgroundEnabled(enabled: Boolean) {
            mainHandler.post {
                preferences.edit().putBoolean(BACKGROUND_ENABLED_KEY, enabled).apply()
                if (enabled) startConnectionServiceIfReady() else stopConnectionService()
            }
        }

        @JavascriptInterface fun setConnectionConnected(connected: Boolean) {
            mainHandler.post {
                webViewConnected = connected
                if (connected) startConnectionServiceIfReady()
            }
        }

        @JavascriptInterface fun setBarColors(top: String, bottom: String) {
            val topColor = parseCssColor(top) ?: return
            val bottomColor = parseCssColor(bottom) ?: return
            mainHandler.post { if (webView != null) applyBarColors(topColor, bottomColor) }
        }

        @JavascriptInterface fun changeServer() {
            mainHandler.post { showServerChooser(null, baseUrl) }
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
    private fun dp(value: Float): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val SERVER_URL_KEY = "server_url"
        private const val BACKGROUND_ENABLED_KEY = "background_enabled"
        private const val BATTERY_ASKED_KEY = "battery_optimization_asked"
        private const val NOTIFICATION_ASKED_KEY = "notification_permission_asked"
        private const val FILE_REQUEST = 401
        private const val AUDIO_REQUEST = 402
        private const val NOTIFICATION_REQUEST = 403
        private const val CHANNEL_ID = "messages"
        private const val NOTIFICATION_PATH = "conversationPath"

        // Samples what the page actually paints at its top and bottom edge and hands it to the bars, so the
        // status bar continues the header and the navigation bar continues the composer or list footer.
        // <meta name="theme-color"> holds one colour per theme, but the headers differ per page and style.
        // Injected by the shell, so it also works against servers that predate the Android app.
        private const val BAR_COLOR_WATCH = """
            (function(){
              if (window.__badbotBarWatch) return; window.__badbotBarWatch = true;
              function parse(c){
                var m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c || '');
                if (!m) return null;
                return {r:+m[1], g:+m[2], b:+m[3], a: m[4] === undefined ? 1 : +m[4]};
              }
              function paintAt(y){
                var el = document.elementFromPoint(Math.floor(innerWidth / 2), y);
                for (; el && el.nodeType === 1; el = el.parentElement){
                  var st = getComputedStyle(el);
                  var c = parse(st.backgroundColor);
                  if (c && c.a > 0.85) return c;
                  var g = /^(?:linear|radial)-gradient\((.*)/.exec(st.backgroundImage);
                  if (g){ var first = parse((/rgba?\([^)]*\)/.exec(g[1]) || [''])[0]); if (first && first.a > 0.85) return first; }
                }
                return parse(getComputedStyle(document.body).backgroundColor) || {r:255,g:255,b:255,a:1};
              }
              function hex(c){ return '#' + [c.r,c.g,c.b].map(function(v){ return ('0' + Math.round(v).toString(16)).slice(-2); }).join(''); }
              var last = '', timer = 0;
              function report(){
                timer = 0;
                if (!window.pibotAndroid || !pibotAndroid.setBarColors) return;
                var top = hex(paintAt(1)), bottom = hex(paintAt(innerHeight - 2));
                if (top + bottom === last) return;
                last = top + bottom; pibotAndroid.setBarColors(top, bottom);
              }
              function soon(){ if (!timer) timer = setTimeout(report, 250); }
              new MutationObserver(soon).observe(document.documentElement, {subtree:true, childList:true, attributes:true, attributeFilter:['class','data-theme','data-ui-style','style']});
              addEventListener('popstate', soon); addEventListener('resize', soon);
              report(); setTimeout(report, 800);
            })();
        """
    }
}
