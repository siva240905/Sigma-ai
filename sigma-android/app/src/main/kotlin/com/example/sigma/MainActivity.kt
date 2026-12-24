package com.example.sigma

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.RingtoneManager
import android.media.projection.MediaProjectionManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.StatFs
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.MediaStore
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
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
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import kotlin.math.roundToInt

class MainActivity : ComponentActivity() {

    companion object {
        const val EXTRA_WAKE = "sigma_wake"
        private const val BASE_URL = "https://sigma-ai-sigma-mobile.vercel.app/"
    }

    private lateinit var webView: WebView
    private lateinit var bgBtn: Button
    private lateinit var bubbleBtn: Button
    private lateinit var castBtn: Button
    private lateinit var statusLabel: TextView
    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingVoiceStart = false

    private var speechRecognizer: SpeechRecognizer? = null
    private var isRecognizing = false
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var finalUtteranceId: String = ""
    private var pendingTtsText: String = ""
    private var ttsFocusRequest: AudioFocusRequest? = null

    private val mirrorIntentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        if (res.resultCode == Activity.RESULT_OK && res.data != null) {
            val svc = Intent(this, SigmaScreenMirrorService::class.java).apply {
                action = SigmaScreenMirrorService.ACTION_START
                putExtra(SigmaScreenMirrorService.EXTRA_RESULT_CODE, res.resultCode)
                putExtra(SigmaScreenMirrorService.EXTRA_DATA_INTENT, res.data)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(svc)
                } else {
                    startService(svc)
                }
            } catch (_: Throwable) {}
            castBtn.postDelayed({ refreshNativeBar() }, 350)
            if (!SigmaAccessibilityService.isEnabled()) {
                AlertDialog.Builder(this)
                    .setTitle("Enable Laptop Touch Control")
                    .setMessage(
                        "Your phone screen is now mirroring.\n\n" +
                        "If Android shows 'Restricted setting' in Accessibility:\n" +
                        "1. Tap 'Open App Info'\n" +
                        "2. Tap ⋮ (top-right) -> 'Allow restricted settings'\n" +
                        "3. Return to Accessibility -> turn ON 'Sigma Remote Control'."
                    )
                    .setPositiveButton("Open App Info") { _, _ ->
                        try {
                            startActivity(
                                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                            )
                        } catch (_: Throwable) {}
                    }
                    .setNeutralButton("Accessibility") { _, _ ->
                        try { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) } catch (_: Throwable) {}
                    }
                    .setNegativeButton("View Only", null)
                    .show()
            }
        }
        refreshNativeBar()
    }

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

        @Suppress("DEPRECATION")
        window.statusBarColor = Color.BLACK
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.BLACK
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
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
        abandonTtsAudioFocus()
        tts = null
        resumeWakeMic()
        super.onDestroy()
    }

    private fun requestTtsAudioFocus() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val attrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(attrs)
                    .build()
                ttsFocusRequest = req
                am.requestAudioFocus(req)
            } else {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            }
        } catch (_: Throwable) {}
    }

    private fun abandonTtsAudioFocus() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ttsFocusRequest?.let { am.abandonAudioFocusRequest(it) }
                ttsFocusRequest = null
            } else {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(null)
            }
        } catch (_: Throwable) {}
    }

    private fun splitSpeechChunks(text: String, maxLen: Int = 200): List<String> {
        val clean = text.replace(Regex("\\s+"), " ").trim()
        if (clean.length <= maxLen) return listOf(clean)
        val sentences = clean.split(Regex("(?<=[.!?])\\s+")).filter { it.isNotBlank() }
        val out = mutableListOf<String>()
        val buf = StringBuilder()
        for (s in sentences) {
            if (s.length > maxLen) {
                if (buf.isNotEmpty()) {
                    out.add(buf.toString().trim())
                    buf.setLength(0)
                }
                var idx = 0
                while (idx < s.length) {
                    val end = (idx + maxLen).coerceAtMost(s.length)
                    val splitAt = if (end < s.length) s.lastIndexOf(' ', end).let { if (it > idx + 40) it else end } else end
                    out.add(s.substring(idx, splitAt).trim())
                    idx = splitAt
                }
            } else if (buf.length + s.length + 1 > maxLen) {
                out.add(buf.toString().trim())
                buf.setLength(0)
                buf.append(s)
            } else {
                if (buf.isNotEmpty()) buf.append(' ')
                buf.append(s)
            }
        }
        if (buf.isNotEmpty()) out.add(buf.toString().trim())
        return out.filter { it.isNotBlank() }
    }

    private fun speakNativeText(raw: String) {
        val clean = raw
            .replace(Regex("https?://\\S+"), "link")
            .replace(Regex("[*_`#]"), "")
            .trim()
            .take(1200)
        if (clean.isBlank()) {
            evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();")
            return
        }
        if (!ttsReady || tts == null) {
            pendingTtsText = clean
            webView.postDelayed({
                if (!ttsReady && pendingTtsText.isNotEmpty()) {
                    pendingTtsText = ""
                    evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();")
                }
            }, 3000L)
            return
        }
        runOnUiThread {
            if (isRecognizing) {
                try { speechRecognizer?.cancel() } catch (_: Throwable) {}
                isRecognizing = false
            }
            requestTtsAudioFocus()
            val chunks = splitSpeechChunks(clean)
            val stamp = System.currentTimeMillis()
            finalUtteranceId = "sigma_${stamp}_${chunks.lastIndex}"
            chunks.forEachIndexed { idx, part ->
                val mode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
                val uid = "sigma_${stamp}_$idx"
                tts?.speak(part, mode, null, uid)
            }
        }
    }

    private fun initTts() {
        tts = TextToSpeech(this) { status ->
            if (status == TextToSpeech.SUCCESS) {
                ttsReady = true
                try {
                    val attrs = AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANT)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                    tts?.setAudioAttributes(attrs)
                    tts?.language = Locale.US
                    tts?.setSpeechRate(1.02f)
                } catch (_: Throwable) {}
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        if (utteranceId == finalUtteranceId || finalUtteranceId.isEmpty()) {
                            runOnUiThread {
                                abandonTtsAudioFocus()
                                evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();")
                            }
                        }
                    }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        if (utteranceId == finalUtteranceId || finalUtteranceId.isEmpty()) {
                            runOnUiThread {
                                abandonTtsAudioFocus()
                                evalJs("window.__onNativeTtsEnd && window.__onNativeTtsEnd();")
                            }
                        }
                    }
                })
                if (pendingTtsText.isNotBlank()) {
                    val queued = pendingTtsText
                    pendingTtsText = ""
                    speakNativeText(queued)
                }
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
        val hasMic = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!hasMic) {
            runOnUiThread {
                pendingVoiceStart = true
                requestRuntimePermissions()
            }
            return
        }

        try { tts?.stop() } catch (_: Throwable) {}
        abandonTtsAudioFocus()

        Thread {
            SigmaWakeService.pauseMicAndAwaitRelease(420L)
            runOnUiThread { beginSpeechRecognitionSession() }
        }.start()
    }

    private fun beginSpeechRecognitionSession() {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            launchSystemVoicePopup()
            return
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
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 4000L)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1500L)
                putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L)
                putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
            }
            sr.startListening(recIntent)
        } catch (_: Throwable) {
            isRecognizing = false
            launchSystemVoicePopup()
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

    private fun toggleScreenMirror() {
        if (SigmaScreenMirrorService.isMirroring) {
            val stopSvc = Intent(this, SigmaScreenMirrorService::class.java).apply {
                action = SigmaScreenMirrorService.ACTION_STOP
            }
            try { startService(stopSvc) } catch (_: Throwable) {}
            castBtn.postDelayed({ refreshNativeBar() }, 250)
            return
        }
        val pcUrl = SigmaHeadlessEngine.getPcUrl(this)
        if (pcUrl.isEmpty()) {
            Toast.makeText(this, "Enter your PC URL + PIN in SETUP first", Toast.LENGTH_LONG).show()
            return
        }
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        mirrorIntentLauncher.launch(mpm.createScreenCaptureIntent())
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

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun stylePill(btn: Button, active: Boolean) {
        val bg = GradientDrawable().apply {
            cornerRadius = dp(16).toFloat()
            if (active) {
                setColor(Color.parseColor("#F5F5F5"))
                setStroke(dp(1), Color.parseColor("#F5F5F5"))
            } else {
                setColor(Color.parseColor("#141418"))
                setStroke(dp(1), Color.parseColor("#28F5F5F5"))
            }
        }
        btn.background = bg
        btn.setTextColor(Color.parseColor(if (active) "#0B0B0B" else "#F5F5F5"))
        btn.setTypeface(null, if (active) Typeface.BOLD else Typeface.NORMAL)
    }

    private fun makePill(text: String, onClick: () -> Unit): Button = Button(this).apply {
        this.text = text
        textSize = 11f
        isAllCaps = true
        stateListAnimator = null
        setPadding(dp(12), dp(5), dp(12), dp(5))
        minimumHeight = 0
        minHeight = 0
        minimumWidth = 0
        minWidth = 0
        stylePill(this, false)
        setOnClickListener { onClick() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            fitsSystemWindows = true
        }

        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.BLACK)
            setPadding(dp(14), dp(8), dp(14), dp(8))
        }

        statusLabel = TextView(this).apply {
            text = "● SIGMA READY"
            textSize = 11f
            letterSpacing = 0.08f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#F5F5F5"))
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
        castBtn = makePill("CAST") { toggleScreenMirror() }
        val asstBtn = makePill("ASST") { openAssistantSettings() }

        val gap = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            marginStart = dp(6)
        }
        bar.addView(statusLabel)
        bar.addView(bgBtn)
        bar.addView(bubbleBtn, gap)
        bar.addView(castBtn, gap)
        bar.addView(asstBtn, gap)

        val divider = View(this).apply {
            setBackgroundColor(Color.parseColor("#1EF5F5F5"))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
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
        root.addView(divider)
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
        val castOn = SigmaScreenMirrorService.isMirroring
        bgBtn.text = if (bgOn) "BG ON" else "BG"
        stylePill(bgBtn, bgOn)
        bubbleBtn.text = if (orbOn) "ORB ON" else "ORB"
        stylePill(bubbleBtn, orbOn)
        castBtn.text = if (castOn) "CAST ON" else "CAST"
        stylePill(castBtn, castOn)
        statusLabel.text = if (castOn) "● MIRRORING" else if (bgOn) "● SIGMA READY" else "○ BG PAUSED"
        statusLabel.setTextColor(Color.parseColor(if (castOn || bgOn) "#F5F5F5" else "#9CA3AF"))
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
        fun syncConfig(json: String) {
            try {
                SigmaHeadlessEngine.saveSyncedConfig(this@MainActivity, json)
            } catch (_: Throwable) {}
        }

        @JavascriptInterface
        fun startScreenMirror() {
            runOnUiThread {
                if (!SigmaScreenMirrorService.isMirroring) toggleScreenMirror()
            }
        }

        @JavascriptInterface
        fun stopScreenMirror() {
            runOnUiThread {
                if (SigmaScreenMirrorService.isMirroring) toggleScreenMirror()
            }
        }

        @JavascriptInterface
        fun speak(text: String) {
            speakNativeText(text)
        }

        @JavascriptInterface
        fun stopSpeaking() {
            pendingTtsText = ""
            finalUtteranceId = ""
            try { tts?.stop() } catch (_: Throwable) {}
            abandonTtsAudioFocus()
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
                    "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS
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

        @JavascriptInterface
        fun setOrbState(state: String) {
            if (!SigmaFloatingOrbService.isShowing) return
            try {
                val i = Intent(this@MainActivity, SigmaFloatingOrbService::class.java).apply {
                    action = SigmaFloatingOrbService.ACTION_SET_STATE
                    putExtra(SigmaFloatingOrbService.EXTRA_STATE, state)
                }
                startService(i)
            } catch (_: Throwable) {}
        }

        @JavascriptInterface
        fun getDeviceHealth(): String {
            return try {
                val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
                val batteryPct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                val charging = bm.isCharging

                val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
                val mem = ActivityManager.MemoryInfo()
                am.getMemoryInfo(mem)
                val availRamGb = ((mem.availMem / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0
                val totalRamGb = ((mem.totalMem / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0
                val usedRamPct = if (mem.totalMem > 0) (((mem.totalMem - mem.availMem).toDouble() / mem.totalMem) * 100.0).roundToInt() else 0

                val stat = StatFs(Environment.getDataDirectory().path)
                val freeStorageGb = ((stat.availableBytes / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0
                val totalStorageGb = ((stat.totalBytes / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0

                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
                val caps = cm.getNetworkCapabilities(cm.activeNetwork)
                val network = when {
                    caps == null -> "Offline"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "Mobile Data"
                    else -> "Connected"
                }

                val curBright = try {
                    Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS)
                } catch (_: Throwable) { 128 }
                val brightPct = ((curBright / 255.0) * 100.0).roundToInt().coerceIn(0, 100)

                JSONObject().apply {
                    put("batteryPct", batteryPct)
                    put("charging", charging)
                    put("usedRamPct", usedRamPct)
                    put("availRamGb", availRamGb)
                    put("totalRamGb", totalRamGb)
                    put("freeStorageGb", freeStorageGb)
                    put("totalStorageGb", totalStorageGb)
                    put("network", network)
                    put("brightnessPct", brightPct)
                }.toString()
            } catch (_: Throwable) {
                "{}"
            }
        }

        @JavascriptInterface
        fun copyToClipboard(text: String): Boolean {
            return try {
                runOnUiThread {
                    val cb = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    cb.setPrimaryClip(ClipData.newPlainText("Sigma", text))
                }
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun getClipboardText(): String {
            return try {
                val cb = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val item = cb.primaryClip?.getItemAt(0)
                item?.coerceToText(this@MainActivity)?.toString()?.trim() ?: ""
            } catch (_: Throwable) {
                ""
            }
        }

        @JavascriptInterface
        fun shareText(title: String, text: String): Boolean {
            if (text.isBlank()) return false
            return try {
                val i = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title.ifBlank { "Shared from SIGMA" })
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                startActivity(Intent.createChooser(i, title.ifBlank { "Share via SIGMA" }).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun openCamera(video: Boolean): Boolean {
            return try {
                val action = if (video) MediaStore.INTENT_ACTION_VIDEO_CAMERA else MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA
                startActivity(Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            } catch (_: Throwable) {
                try {
                    val fallback = if (video) MediaStore.ACTION_VIDEO_CAPTURE else MediaStore.ACTION_IMAGE_CAPTURE
                    startActivity(Intent(fallback).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    true
                } catch (_: Throwable) {
                    false
                }
            }
        }

        @JavascriptInterface
        fun openQuickPanel(panel: String): Boolean {
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val action = when (panel.lowercase()) {
                        "wifi", "internet", "network" -> Settings.Panel.ACTION_INTERNET_CONNECTIVITY
                        "volume", "sound", "audio" -> Settings.Panel.ACTION_VOLUME
                        "nfc" -> Settings.Panel.ACTION_NFC
                        else -> Settings.Panel.ACTION_INTERNET_CONNECTIVITY
                    }
                    startActivity(Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    true
                } else {
                    openSystemSettings(panel)
                }
            } catch (_: Throwable) {
                openSystemSettings(panel)
            }
        }

        @JavascriptInterface
        fun adjustBrightness(op: String, percent: Int): String {
            return try {
                val cur = Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128)
                val target = when (op.lowercase()) {
                    "up" -> (cur + 52).coerceAtMost(255)
                    "down" -> (cur - 52).coerceAtLeast(15)
                    "max" -> 255
                    "min", "low" -> 20
                    "set" -> ((percent.coerceIn(5, 100) / 100.0) * 255.0).roundToInt().coerceIn(15, 255)
                    else -> cur
                }
                val windowRatio = (target / 255f).coerceIn(0.05f, 1.0f)
                runOnUiThread {
                    val lp = window.attributes
                    lp.screenBrightness = windowRatio
                    window.attributes = lp
                }
                if (Settings.System.canWrite(this@MainActivity)) {
                    Settings.System.putInt(
                        contentResolver,
                        Settings.System.SCREEN_BRIGHTNESS_MODE,
                        Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL
                    )
                    Settings.System.putInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, target)
                    val pct = ((target / 255.0) * 100.0).roundToInt()
                    "ok|$pct"
                } else {
                    val pct = ((target / 255.0) * 100.0).roundToInt()
                    "window_only|$pct"
                }
            } catch (_: Throwable) {
                "error|0"
            }
        }

        @JavascriptInterface
        fun requestWriteSettings() {
            try {
                if (!Settings.System.canWrite(this@MainActivity)) {
                    val i = Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:$packageName")).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    startActivity(i)
                }
            } catch (_: Throwable) {}
        }

        @JavascriptInterface
        fun ringFindPhone(): Boolean {
            return try {
                val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                    ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val ringtone = RingtoneManager.getRingtone(applicationContext, uri)
                ringtone?.play()
                val vib = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
                } else {
                    @Suppress("DEPRECATION")
                    getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vib?.vibrate(VibrationEffect.createWaveform(longArrayOf(0, 350, 180, 350, 180, 450), -1))
                } else {
                    @Suppress("DEPRECATION")
                    vib?.vibrate(700)
                }
                webView.postDelayed({ try { ringtone?.stop() } catch (_: Throwable) {} }, 4500L)
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun startPilot(goal: String): String {
            return SigmaPilotEngine.runGoal(this@MainActivity, goal)
        }

        @JavascriptInterface
        fun stopPilot(): String {
            return SigmaPilotEngine.requestStop()
        }

        @JavascriptInterface
        fun isAccessibilityEnabled(): Boolean {
            return SigmaAccessibilityService.isEnabled()
        }

        @JavascriptInterface
        fun setOrbTheme(theme: String): Boolean {
            return try {
                val i = Intent(this@MainActivity, SigmaFloatingOrbService::class.java).apply {
                    action = SigmaFloatingOrbService.ACTION_SET_THEME
                    putExtra(SigmaFloatingOrbService.EXTRA_THEME, theme)
                }
                startService(i)
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun fetchLeetCodeDaily(): String {
            return try {
                val conn = (URL("https://leetcode.com/graphql").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 6000
                    readTimeout = 6000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("Referer", "https://leetcode.com/problemset/")
                    setRequestProperty("User-Agent", "Mozilla/5.0")
                }
                val payload = """{"query":"query { activeDailyCodingChallengeQuestion { date link question { questionFrontendId title titleSlug difficulty acRate } } }"}"""
                conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
                if (conn.responseCode !in 200..299) return ""
                val raw = conn.inputStream.bufferedReader().use { it.readText() }
                val root = JSONObject(raw)
                val daily = root.optJSONObject("data")?.optJSONObject("activeDailyCodingChallengeQuestion") ?: return ""
                val q = daily.optJSONObject("question") ?: return ""
                val link = daily.optString("link", "")
                JSONObject().apply {
                    put("date", daily.optString("date", ""))
                    put("id", q.optString("questionFrontendId", ""))
                    put("title", q.optString("title", ""))
                    put("difficulty", q.optString("difficulty", ""))
                    put("acRate", ((q.optDouble("acRate", 0.0) * 10.0).roundToInt() / 10.0))
                    put("url", if (link.startsWith("http")) link else "https://leetcode.com$link")
                }.toString()
            } catch (_: Throwable) {
                ""
            }
        }
    }
}
