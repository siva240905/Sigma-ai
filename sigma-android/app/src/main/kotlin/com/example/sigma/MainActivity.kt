package com.example.sigma

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat

class MainActivity : ComponentActivity() {

    companion object {
        const val EXTRA_WAKE = "sigma_wake"
        private const val BASE_URL = "https://sigma-ai-sigma-mobile.vercel.app/"
    }

    private lateinit var webView: WebView
    private lateinit var bgBtn: Button
    private lateinit var bubbleBtn: Button
    private lateinit var statusLabel: TextView
    private var pendingPermissionRequest: PermissionRequest? = null

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val micOk = results[Manifest.permission.RECORD_AUDIO] == true ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        pendingPermissionRequest?.let { req ->
            if (micOk) req.grant(req.resources) else req.deny()
            pendingPermissionRequest = null
        }
        if (micOk && isBgEnabled()) {
            startBgService()
        }
        refreshNativeBar()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            )
        }

        buildUi()
        requestRuntimePermissions()

        if (isBgEnabled()) {
            startBgService()
        }

        val shouldWake = isWakeIntent(intent)
        webView.loadUrl(if (shouldWake) "${BASE_URL}?wake=1" else BASE_URL)
        refreshNativeBar()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (::webView.isInitialized && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    moveTaskToBack(true)
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (isWakeIntent(intent) && ::webView.isInitialized) {
            webView.evaluateJavascript(
                "window.dispatchEvent(new Event('sigma-native-wake'));",
                null
            )
        }
    }

    override fun onResume() {
        super.onResume()
        refreshNativeBar()
    }

    private fun isWakeIntent(i: Intent?): Boolean {
        if (i == null) return false
        return i.getBooleanExtra(EXTRA_WAKE, false) ||
            i.action == Intent.ACTION_ASSIST ||
            i.action == Intent.ACTION_VOICE_COMMAND
    }

    private fun isBgEnabled(): Boolean =
        getSharedPreferences(SigmaWakeService.PREFS, MODE_PRIVATE)
            .getBoolean(SigmaWakeService.KEY_BG_ENABLED, true)

    private fun requestRuntimePermissions() {
        val needed = mutableListOf<String>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isNotEmpty()) {
            permLauncher.launch(needed.toTypedArray())
        }
    }

    private fun startBgService() {
        val svc = Intent(this, SigmaWakeService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc)
            } else {
                startService(svc)
            }
        } catch (_: Throwable) {}
    }

    private fun stopBgService() {
        val svc = Intent(this, SigmaWakeService::class.java).apply {
            action = SigmaWakeService.ACTION_STOP
        }
        try { startService(svc) } catch (_: Throwable) {}
    }

    private fun toggleFloatingBubble() {
        if (!Settings.canDrawOverlays(this)) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
            return
        }
        val svc = Intent(this, SigmaFloatingOrbService::class.java).apply {
            action = SigmaFloatingOrbService.ACTION_TOGGLE
        }
        startService(svc)
        bgBtn.postDelayed({ refreshNativeBar() }, 250)
    }

    private fun openAssistantSettings() {
        try {
            startActivity(Intent(Settings.ACTION_VOICE_INPUT_SETTINGS))
        } catch (_: Throwable) {
            try {
                startActivity(Intent(Settings.ACTION_SETTINGS))
            } catch (_: Throwable) {}
        }
    }

    private fun makePill(text: String, onClick: () -> Unit): Button = Button(this).apply {
        this.text = text
        textSize = 11f
        isAllCaps = true
        setTextColor(Color.parseColor("#F5F5F5"))
        setBackgroundColor(Color.parseColor("#162332"))
        setPadding(18, 6, 18, 6)
        minimumHeight = 0
        minHeight = 0
        setOnClickListener { onClick() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0B0B0B"))
            fitsSystemWindows = true
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#0B0B0B"))
            setPadding(20, 12, 20, 10)
        }

        statusLabel = TextView(this).apply {
            text = "NATIVE BG"
            textSize = 11f
            setTextColor(Color.parseColor("#38D9FF"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        bgBtn = makePill("BG: ON") {
            if (SigmaWakeService.isRunning) {
                stopBgService()
            } else {
                getSharedPreferences(SigmaWakeService.PREFS, MODE_PRIVATE).edit().putBoolean(SigmaWakeService.KEY_BG_ENABLED, true).apply()
                startBgService()
            }
            bgBtn.postDelayed({ refreshNativeBar() }, 250)
        }

        bubbleBtn = makePill("ORB") { toggleFloatingBubble() }
        val asstBtn = makePill("ASST") { openAssistantSettings() }

        val gap = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            marginStart = 12
        }
        bar.addView(statusLabel)
        bar.addView(bgBtn)
        bar.addView(bubbleBtn, gap)
        bar.addView(asstBtn, gap)

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#030911"))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    runOnUiThread {
                        val wantsAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                        if (!wantsAudio) {
                            request.grant(request.resources)
                            return@runOnUiThread
                        }
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                            request.grant(request.resources)
                        } else {
                            pendingPermissionRequest = request
                            requestRuntimePermissions()
                        }
                    }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val uri = request.url
                    val scheme = (uri.scheme ?: "").lowercase()
                    if (scheme in setOf("http", "https")) {
                        val host = (uri.host ?: "").lowercase()
                        if (host.contains("sigma-ai-sigma-mobile.vercel.app") || host == "127.0.0.1") {
                            return false
                        }
                    }
                    return handleExternalUri(uri)
                }

                override fun onPageFinished(view: WebView, url: String) {
                    super.onPageFinished(view, url)
                    view.evaluateJavascript(
                        """
                        if (!window.__sigmaNativeWakeWired) {
                          window.__sigmaNativeWakeWired = true;
                          window.addEventListener('sigma-native-wake', () => {
                            const btn = document.getElementById('orbBtn') || document.getElementById('micBtn');
                            if (btn) btn.click();
                          });
                        }
                        """.trimIndent(),
                        null
                    )
                }
            }
        }

        root.addView(bar)
        root.addView(webView)
        setContentView(root)
    }

    private fun handleExternalUri(uri: Uri): Boolean {
        return try {
            val raw = uri.toString()
            val intent = when {
                raw.startsWith("intent://", ignoreCase = true) -> Intent.parseUri(raw, Intent.URI_INTENT_SCHEME)
                raw.startsWith("tel:", ignoreCase = true) -> Intent(Intent.ACTION_DIAL, uri)
                else -> Intent(Intent.ACTION_VIEW, uri)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun refreshNativeBar() {
        val bgOn = SigmaWakeService.isRunning || isBgEnabled()
        val orbOn = SigmaFloatingOrbService.isShowing
        bgBtn.text = if (bgOn) "BG: ON" else "BG: OFF"
        bgBtn.setTextColor(Color.parseColor(if (bgOn) "#34F5C5" else "#F5F5F5"))
        bubbleBtn.text = if (orbOn) "ORB: ON" else "ORB"
        bubbleBtn.setTextColor(Color.parseColor(if (orbOn) "#38D9FF" else "#F5F5F5"))
        statusLabel.text = if (bgOn) "BG: DOUBLE-CLAP ACTIVE" else "BG: PAUSED"
    }
}
