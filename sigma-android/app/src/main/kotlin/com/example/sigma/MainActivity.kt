package com.example.sigma

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.view.Gravity
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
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
import org.json.JSONObject
import java.util.Locale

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
    private var pendingVoiceStart = false

    private var speechRecognizer: SpeechRecognizer? = null
    private var isRecognizing = false
    private var tts: TextToSpeech? = null
    private var ttsReady = false

    private val voiceIntentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        resumeWakeMic()
        if (res.resultCode == Activity.RESULT_OK) {
            val matches = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
            val text = matches?.firstOrNull()?.trim().orEmpty()
            if (text.isNotEmpty()) {
                evalJs("window.__onNativeSpeechResult && window.__onNativeSpeechResult(${JSONObject.quote(text)}, true);")
                return@registerForActivityResult
            }
        }
        evalJs("window.__onNativeSpeechEnd && window.__onNativeSpeechEnd();")
    }

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val micOk = results[Manifest.permission.RECORD_AUDIO] == true ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        pendingPermissionRequest?.let { req ->
            if (micOk) req.grant(req.resources) else req.deny()
            pendingPermissionRequest = null
        }
        if (micOk && pendingVoiceStart) {
            pendingVoiceStart = false
            startNativeSpeechInternal()
        } else if (micOk && isBgEnabled()) {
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

        initTts()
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
        if (isWakeIntent(intent)) {
            startNativeSpeechInternal()
        }
    }

    override fun onResume() {
        super.onResume()
        refreshNativeBar()
    }

    override fun onDestroy() {
        try { speechRecognizer?.destroy() } catch (_: Throwable) {}
        speechRecognizer = null
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Throwable) {}
        tts = null
        resumeWakeMic()
        super.onDestroy()
    }

    private fun initTts() {
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                ttsReady = true
                try { tts?.language = Locale.US } catch (_: Throwable) {}
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        runOnUiThread { evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();") }
                    }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        runOnUiThread { evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();") }
                    }
                })
            }
        }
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

    private fun pauseWakeMic() {
        if (!SigmaWakeService.isRunning) return
        val svc = Intent(this, SigmaWakeService::class.java).apply {
            action = SigmaWakeService.ACTION_PAUSE_MIC
        }
        try { startService(svc) } catch (_: Throwable) {}
    }

    private fun resumeWakeMic() {
        if (!SigmaWakeService.isRunning) return
        val svc = Intent(this, SigmaWakeService::class.java).apply {
            action = SigmaWakeService.ACTION_RESUME_MIC
        }
        try { startService(svc) } catch (_: Throwable) {}
    }

    private fun evalJs(js: String) {
        if (!::webView.isInitialized) return
        runOnUiThread {
            try { webView.evaluateJavascript(js, null) } catch (_: Throwable) {}
        }
    }

    private fun startNativeSpeechInternal() {
        runOnUiThread {
            val hasMic = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            if (!hasMic) {
                pendingVoiceStart = true
                requestRuntimePermissions()
                return@runOnUiThread
            }

            pauseWakeMic()

            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                launchSystemVoicePopup()
                return@runOnUiThread
            }

            try {
                speechRecognizer?.destroy()
                val sr = SpeechRecognizer.createSpeechRecognizer(this)
                speechRecognizer = sr
                sr.setRecognitionListener(object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) {
                        isRecognizing = true
                        evalJs("window.__onNativeSpeechReady && window.__onNativeSpeechReady();")
                    }
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}
                    override fun onError(error: Int) {
                        isRecognizing = false
                        resumeWakeMic()
                        val msg = when (error) {
                            SpeechRecognizer.ERROR_AUDIO -> "Audio error"
                            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Mic permission denied"
                            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Network error"
                            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech heard"
                            SpeechRecognizer.ERROR_CLIENT -> {
                                launchSystemVoicePopup()
                                return
                            }
                            else -> "Speech error ($error)"
                        }
                        evalJs("window.__onNativeSpeechError && window.__onNativeSpeechError(${JSONObject.quote(msg)});")
                    }
                    override fun onResults(results: Bundle?) {
                        isRecognizing = false
                        resumeWakeMic()
                        val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            ?.firstOrNull()?.trim().orEmpty()
                        if (text.isNotEmpty()) {
                            evalJs("window.__onNativeSpeechResult && window.__onNativeSpeechResult(${JSONObject.quote(text)}, true);")
                        } else {
                            evalJs("window.__onNativeSpeechEnd && window.__onNativeSpeechEnd();")
                        }
                    }
                    override fun onPartialResults(partialResults: Bundle?) {
                        val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                            ?.firstOrNull()?.trim().orEmpty()
                        if (text.isNotEmpty()) {
                            evalJs("window.__onNativeSpeechResult && window.__onNativeSpeechResult(${JSONObject.quote(text)}, false);")
                        }
                    }
                    override fun onEvent(eventType: Int, params: Bundle?) {}
                })

                val recIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-IN")
                    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                    putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
                    putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
                }
                sr.startListening(recIntent)
            } catch (_: Throwable) {
                isRecognizing = false
                launchSystemVoicePopup()
            }
        }
    }

    private fun launchSystemVoicePopup() {
        try {
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak to Sigma...")
            }
            voiceIntentLauncher.launch(intent)
        } catch (t: Throwable) {
            resumeWakeMic()
            evalJs("window.__onNativeSpeechError && window.__onNativeSpeechError(${JSONObject.quote(t.message ?: "Speech unavailable")});")
        }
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
            addJavascriptInterface(SigmaBridge(), "SigmaNative")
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
                    evalJs(
                        """
                        if (!window.__sigmaNativeWakeWired) {
                          window.__sigmaNativeWakeWired = true;
                          window.addEventListener('sigma-native-wake', () => {
                            if (window.SigmaNative && typeof window.__sigmaTriggerNativeMic === 'function') {
                              window.__sigmaTriggerNativeMic();
                            } else {
                              const btn = document.getElementById('orbBtn') || document.getElementById('micBtn');
                              if (btn) btn.click();
                            }
                          });
                        }
                        """.trimIndent()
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

    inner class SigmaBridge {
        @JavascriptInterface
        fun isNativeApp(): Boolean = true

        @JavascriptInterface
        fun startListening() {
            startNativeSpeechInternal()
        }

        @JavascriptInterface
        fun stopListening() {
            runOnUiThread {
                try { speechRecognizer?.stopListening() } catch (_: Throwable) {}
                isRecognizing = false
                resumeWakeMic()
            }
        }

        @JavascriptInterface
        fun speak(text: String) {
            if (!ttsReady || text.isBlank()) {
                evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();")
                return
            }
            val clean = text.replace(Regex("https?://\\S+"), "link").replace(Regex("[*_`#]"), "").trim().take(900)
            tts?.speak(clean, TextToSpeech.QUEUE_FLUSH, null, "sigma_${System.currentTimeMillis()}")
        }

        @JavascriptInterface
        fun stopSpeaking() {
            try { tts?.stop() } catch (_: Throwable) {}
        }

        @JavascriptInterface
        fun setAlarm(hour: Int, minute: Int, label: String): Boolean {
            return try {
                val i = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                    putExtra(AlarmClock.EXTRA_HOUR, hour.coerceIn(0, 23))
                    putExtra(AlarmClock.EXTRA_MINUTES, minute.coerceIn(0, 59))
                    putExtra(AlarmClock.EXTRA_MESSAGE, label.ifBlank { "Sigma Alarm" })
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun showAlarms(): Boolean {
            return try {
                val i = Intent(AlarmClock.ACTION_SHOW_ALARMS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun setSystemTimer(seconds: Int, label: String): Boolean {
            return try {
                val i = Intent(AlarmClock.ACTION_SET_TIMER).apply {
                    putExtra(AlarmClock.EXTRA_LENGTH, seconds.coerceAtLeast(1))
                    putExtra(AlarmClock.EXTRA_MESSAGE, label.ifBlank { "Sigma Timer" })
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun setFlashlight(on: Boolean): Boolean {
            return try {
                val cm = getSystemService(Context.CAMERA_SERVICE) as CameraManager
                for (id in cm.cameraIdList) {
                    val hasFlash = cm.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                    if (hasFlash) {
                        cm.setTorchMode(id, on)
                        return true
                    }
                }
                false
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun adjustVolume(op: String): Boolean {
            return try {
                val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
                when (op.lowercase()) {
                    "up" -> am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
                    "down" -> am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
                    "mute" -> am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, AudioManager.FLAG_SHOW_UI)
                    "unmute" -> am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, AudioManager.FLAG_SHOW_UI)
                    "max" -> {
                        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                        am.setStreamVolume(AudioManager.STREAM_MUSIC, max, AudioManager.FLAG_SHOW_UI)
                    }
                }
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun setRingerMode(mode: String): String {
            return try {
                val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
                when (mode.lowercase()) {
                    "silent" -> am.ringerMode = AudioManager.RINGER_MODE_SILENT
                    "vibrate" -> am.ringerMode = AudioManager.RINGER_MODE_VIBRATE
                    else -> am.ringerMode = AudioManager.RINGER_MODE_NORMAL
                }
                "ok"
            } catch (_: SecurityException) {
                "permission"
            } catch (t: Throwable) {
                t.message ?: "error"
            }
        }

        @JavascriptInterface
        fun sendMediaKey(action: String): Boolean {
            return try {
                val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
                val code = when (action.lowercase()) {
                    "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
                    "prev", "previous" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
                    "stop" -> KeyEvent.KEYCODE_MEDIA_STOP
                    else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                }
                am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
                am.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun getBatteryStatus(): String {
            return try {
                val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
                val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                val charging = bm.isCharging
                "$pct%|${if (charging) "charging" else "discharging"}"
            } catch (_: Throwable) {
                ""
            }
        }

        @JavascriptInterface
        fun openSystemSettings(which: String): Boolean {
            return try {
                val act = when (which.lowercase()) {
                    "wifi" -> Settings.ACTION_WIFI_SETTINGS
                    "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
                    "battery" -> Intent.ACTION_POWER_USAGE_SUMMARY
                    "display" -> Settings.ACTION_DISPLAY_SETTINGS
                    "sound" -> Settings.ACTION_SOUND_SETTINGS
                    "dnd" -> Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS
                    else -> Settings.ACTION_SETTINGS
                }
                startActivity(Intent(act).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun openAppByName(name: String, fallbackUrl: String): Boolean {
            val q = name.trim().lowercase()
            if (q.isNotEmpty()) {
                try {
                    val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                    val apps = packageManager.queryIntentActivities(mainIntent, 0)
                    val matched = apps.firstOrNull {
                        it.loadLabel(packageManager).toString().trim().lowercase() == q
                    } ?: apps.firstOrNull {
                        it.loadLabel(packageManager).toString().trim().lowercase().startsWith(q)
                    } ?: apps.firstOrNull {
                        it.loadLabel(packageManager).toString().trim().lowercase().contains(q)
                    }
                    if (matched != null) {
                        val launch = packageManager.getLaunchIntentForPackage(matched.activityInfo.packageName)
                        if (launch != null) {
                            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            startActivity(launch)
                            return true
                        }
                    }
                } catch (_: Throwable) {}
            }
            if (fallbackUrl.isNotBlank()) {
                handleExternalUri(Uri.parse(fallbackUrl))
            }
            return false
        }

        @JavascriptInterface
        fun addCalendarEvent(title: String, startMs: Double): Boolean {
            return try {
                val i = Intent(Intent.ACTION_INSERT).apply {
                    data = CalendarContract.Events.CONTENT_URI
                    putExtra(CalendarContract.Events.TITLE, title.ifBlank { "Sigma Reminder" })
                    if (startMs > 0) {
                        putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs.toLong())
                    }
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
        }
    }
}
