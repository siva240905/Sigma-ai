package com.example.sigma

import android.Manifest
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.sin

class SigmaFloatingOrbService : Service() {

    companion object {
        const val ACTION_SHOW = "com.example.sigma.ACTION_SHOW_ORB"
        const val ACTION_HIDE = "com.example.sigma.ACTION_HIDE_ORB"
        const val ACTION_TOGGLE = "com.example.sigma.ACTION_TOGGLE_ORB"
        const val ACTION_SET_STATE = "com.example.sigma.ACTION_SET_ORB_STATE"
        const val ACTION_SET_THEME = "com.example.sigma.ACTION_SET_ORB_THEME"
        const val ACTION_SHOW_PILOT_BAR = "com.example.sigma.ACTION_SHOW_PILOT_BAR"
        const val ACTION_HIDE_PILOT_BAR = "com.example.sigma.ACTION_HIDE_PILOT_BAR"
        const val ACTION_TOGGLE_PILOT_BAR = "com.example.sigma.ACTION_TOGGLE_PILOT_BAR"
        const val EXTRA_STATE = "orb_state"
        const val EXTRA_THEME = "orb_theme"
        @Volatile var isShowing: Boolean = false
        @Volatile var isPilotBarShowing: Boolean = false
        @Volatile var continuousSessionActive: Boolean = false
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var windowManager: WindowManager? = null
    private var orbView: DynamicPillView? = null
    private var captionView: TextView? = null
    private var pilotBarView: LinearLayout? = null
    private var orbParams: WindowManager.LayoutParams? = null
    private var captionParams: WindowManager.LayoutParams? = null
    @Volatile private var dictateToTypeMode: Boolean = false
    @Volatile private var pendingKeepListening: Boolean = false
    private var silentRetryCount: Int = 0
    private var voiceRestartRunnable: Runnable? = null

    private var speechRecognizer: SpeechRecognizer? = null
    private var isRecognizing = false
    private var isCapturingAudio = false
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var isSpeaking = false
    private var finalUtteranceId = ""
    private var ttsFocusRequest: AudioFocusRequest? = null
    private var hideCaptionRunnable: Runnable? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        initOverlayTts()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_HIDE -> {
                removeOrb()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_TOGGLE -> {
                if (isShowing) {
                    removeOrb()
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            ACTION_SET_STATE -> {
                val state = intent.getStringExtra(EXTRA_STATE) ?: "idle"
                orbView?.setOrbState(state)
                return if (isShowing) START_STICKY else START_NOT_STICKY
            }
            ACTION_SET_THEME -> {
                val theme = intent.getStringExtra(EXTRA_THEME) ?: "cyan"
                getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
                    .edit().putString("orb_theme", theme).apply()
                orbView?.setTheme(theme)
                return if (isShowing) START_STICKY else START_NOT_STICKY
            }
            ACTION_SHOW_PILOT_BAR -> {
                if (!Settings.canDrawOverlays(this)) return START_NOT_STICKY
                showOrb()
                showPilotBar()
                return START_STICKY
            }
            ACTION_HIDE_PILOT_BAR -> {
                hidePilotBar()
                return if (isShowing) START_STICKY else START_NOT_STICKY
            }
            ACTION_TOGGLE_PILOT_BAR -> {
                if (!Settings.canDrawOverlays(this)) return START_NOT_STICKY
                if (isPilotBarShowing) {
                    hidePilotBar()
                    return if (isShowing) START_STICKY else START_NOT_STICKY
                } else {
                    showOrb()
                    showPilotBar()
                    return START_STICKY
                }
            }
        }
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        showOrb()
        val savedTheme = getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
            .getString("orb_theme", "cyan") ?: "cyan"
        orbView?.setTheme(savedTheme)
        return START_STICKY
    }

    override fun onDestroy() {
        stopOverlayVoice()
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Throwable) {}
        tts = null
        abandonTtsFocus()
        removeOrb()
        super.onDestroy()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun initOverlayTts() {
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
                    tts?.setSpeechRate(1.03f)
                } catch (_: Throwable) {}
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {}
                    override fun onDone(utteranceId: String?) {
                        if (utteranceId == finalUtteranceId || finalUtteranceId.isEmpty()) {
                            mainHandler.post { onTtsFinished() }
                        }
                    }
                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        if (utteranceId == finalUtteranceId || finalUtteranceId.isEmpty()) {
                            mainHandler.post { onTtsFinished() }
                        }
                    }
                })
            }
        }
    }

    private fun requestTtsFocus() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANT)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    .build()
                ttsFocusRequest = req
                am.requestAudioFocus(req)
            } else {
                @Suppress("DEPRECATION")
                am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            }
        } catch (_: Throwable) {}
    }

    private fun abandonTtsFocus() {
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

    private fun stopContinuousSession(caption: String = "Stopped listening", hideDelayMs: Long = 2200L) {
        continuousSessionActive = false
        pendingKeepListening = false
        silentRetryCount = 0
        voiceRestartRunnable?.let { mainHandler.removeCallbacks(it) }
        voiceRestartRunnable = null
        if (isCapturingAudio) {
            isCapturingAudio = false
            SigmaWakeService.cancelSpeechCapture()
        }
        if (isRecognizing) {
            stopOverlayVoice()
        }
        orbView?.setOrbState("idle")
        resumeWakeServiceMic()
        showCaption(caption, hideDelayMs)
    }

    private fun handleOverlaySilentRetry(fallbackCaption: String) {
        if (continuousSessionActive && isShowing && silentRetryCount < 6) {
            silentRetryCount += 1
            voiceRestartRunnable?.let { mainHandler.removeCallbacks(it) }
            val r = Runnable {
                voiceRestartRunnable = null
                if (isShowing && continuousSessionActive && !isSpeaking) {
                    beginOverlayVoiceSession()
                }
            }
            voiceRestartRunnable = r
            orbView?.setOrbState("listening")
            showCaption("Listening... (say 'Stop' to end)")
            mainHandler.postDelayed(r, 320L)
            return
        }
        stopContinuousSession(fallbackCaption, 2200L)
    }

    private fun onTtsFinished() {
        isSpeaking = false
        abandonTtsFocus()
        val keep = pendingKeepListening
        pendingKeepListening = false
        voiceRestartRunnable?.let { mainHandler.removeCallbacks(it) }
        voiceRestartRunnable = null
        if (keep && continuousSessionActive && isShowing) {
            orbView?.setOrbState("listening")
            showCaption("Listening for next command...")
            val r = Runnable {
                voiceRestartRunnable = null
                if (isShowing && continuousSessionActive && !isSpeaking) {
                    beginOverlayVoiceSession()
                }
            }
            voiceRestartRunnable = r
            mainHandler.postDelayed(r, 250L)
            return
        }
        orbView?.setOrbState("idle")
        resumeWakeServiceMic()
        scheduleCaptionHide(3200L)
    }

    private fun speakOverlayReply(text: String, keepListeningAfter: Boolean = false) {
        val clean = text.replace(Regex("https?://\\S+"), "link").replace(Regex("[*_`#]"), "").trim().take(600)
        voiceRestartRunnable?.let { mainHandler.removeCallbacks(it) }
        voiceRestartRunnable = null
        pendingKeepListening = keepListeningAfter && continuousSessionActive
        if (!SigmaHeadlessEngine.isTtsEnabled(this) || !ttsReady || tts == null || clean.isBlank()) {
            if (pendingKeepListening && isShowing) {
                pendingKeepListening = false
                orbView?.setOrbState("listening")
                showCaption("Listening for next command...")
                val r = Runnable {
                    voiceRestartRunnable = null
                    if (isShowing && continuousSessionActive) beginOverlayVoiceSession()
                }
                voiceRestartRunnable = r
                mainHandler.postDelayed(r, 220L)
            } else {
                orbView?.setOrbState("idle")
                resumeWakeServiceMic()
                scheduleCaptionHide(3500L)
            }
            return
        }
        isSpeaking = true
        orbView?.setOrbState("speaking")
        requestTtsFocus()
        val chunks = clean.split(Regex("(?<=[.!?])\\s+")).filter { it.isNotBlank() }.ifEmpty { listOf(clean) }
        val stamp = System.currentTimeMillis()
        finalUtteranceId = "orb_${stamp}_${chunks.lastIndex}"
        chunks.forEachIndexed { idx, part ->
            val mode = if (idx == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
            tts?.speak(part, mode, null, "orb_${stamp}_$idx")
        }
        if (pendingKeepListening) {
            val fallback = Runnable {
                voiceRestartRunnable = null
                if (isShowing && continuousSessionActive && pendingKeepListening) {
                    try { tts?.stop() } catch (_: Throwable) {}
                    onTtsFinished()
                }
            }
            voiceRestartRunnable = fallback
            mainHandler.postDelayed(fallback, (clean.length * 95L).coerceIn(2800L, 12000L))
        }
    }

    private fun showCaption(text: String, autoHideMs: Long = 0L) {
        val cv = captionView ?: return
        hideCaptionRunnable?.let { mainHandler.removeCallbacks(it) }
        hideCaptionRunnable = null
        cv.text = text
        cv.visibility = View.VISIBLE
        syncCaptionPosition()
        if (autoHideMs > 0L) scheduleCaptionHide(autoHideMs)
    }

    private fun scheduleCaptionHide(delayMs: Long) {
        hideCaptionRunnable?.let { mainHandler.removeCallbacks(it) }
        val r = Runnable {
            captionView?.visibility = View.GONE
        }
        hideCaptionRunnable = r
        mainHandler.postDelayed(r, delayMs)
    }

    private fun syncCaptionPosition() {
        val lpOrb = orbParams ?: return
        val lpCap = captionParams ?: return
        val cv = captionView ?: return
        val screenW = resources.displayMetrics.widthPixels
        val capW = dp(220)
        val pillW = dp(286)
        val pillH = dp(36)
        lpCap.x = (lpOrb.x + (pillW - capW) / 2).coerceIn(dp(12), (screenW - capW - dp(12)).coerceAtLeast(dp(12)))
        lpCap.y = if (lpOrb.y < dp(120)) {
            lpOrb.y + pillH + dp(8)
        } else {
            (lpOrb.y - dp(54)).coerceAtLeast(dp(28))
        }
        try { windowManager?.updateViewLayout(cv, lpCap) } catch (_: Throwable) {}
    }

    private fun pulseTinyVibration() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                getSystemService(VibratorManager::class.java)?.defaultVibrator
                    ?.vibrate(VibrationEffect.createOneShot(32, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v?.vibrate(VibrationEffect.createOneShot(32, VibrationEffect.DEFAULT_AMPLITUDE))
                } else {
                    @Suppress("DEPRECATION")
                    v?.vibrate(32)
                }
            }
        } catch (_: Throwable) {}
    }

    private fun resumeWakeServiceMic() {
        if (!SigmaWakeService.isRunning) return
        val svc = Intent(this, SigmaWakeService::class.java).apply {
            action = SigmaWakeService.ACTION_RESUME_MIC
        }
        try { startService(svc) } catch (_: Throwable) {}
    }

    private fun stopOverlayVoice() {
        isRecognizing = false
        try { speechRecognizer?.cancel() } catch (_: Throwable) {}
        try { speechRecognizer?.destroy() } catch (_: Throwable) {}
        speechRecognizer = null
    }

    private fun handleOrbTap() {
        if (isSpeaking) {
            try { tts?.stop() } catch (_: Throwable) {}
            isSpeaking = false
            abandonTtsFocus()
            voiceRestartRunnable?.let { mainHandler.removeCallbacks(it) }
            voiceRestartRunnable = null
            continuousSessionActive = true
            silentRetryCount = 0
            pendingKeepListening = false
            beginOverlayVoiceSession()
            return
        }
        if (isCapturingAudio || isRecognizing) {
            stopContinuousSession("Stopped listening", 1600L)
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            openFullApp(wake = true)
            return
        }
        pulseTinyVibration()
        continuousSessionActive = true
        silentRetryCount = 0
        pendingKeepListening = false
        beginOverlayVoiceSession()
    }

    private fun openFullApp(wake: Boolean = false) {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            if (wake) putExtra(MainActivity.EXTRA_WAKE, true)
        }
        try { startActivity(intent) } catch (_: Throwable) {}
    }

    private fun beginOverlayVoiceSession() {
        orbView?.setOrbState("listening")
        showCaption("Speak now...")
        Thread {
            if (SigmaHeadlessEngine.hasTranscriptionRoute(applicationContext)) {
                isCapturingAudio = true
                val wav = SigmaWakeService.captureSpeechWav(7000L) {
                    mainHandler.post {
                        if (isCapturingAudio) showCaption("Listening...")
                    }
                }
                val wasCancelled = !isCapturingAudio
                isCapturingAudio = false
                if (wasCancelled) return@Thread

                if (wav != null && wav.size > 44) {
                    mainHandler.post {
                        orbView?.setOrbState("thinking")
                        showCaption("Understanding...")
                    }
                    val transcript = SigmaHeadlessEngine.transcribeAudioWav(applicationContext, wav)
                    if (!transcript.isNullOrBlank()) {
                        silentRetryCount = 0
                        mainHandler.post {
                            showCaption("> $transcript")
                            runOverlayCommand(transcript)
                        }
                        return@Thread
                    }
                    if (transcript == "") {
                        mainHandler.post {
                            handleOverlaySilentRetry("No speech heard")
                        }
                        return@Thread
                    }
                } else if (wav != null && wav.isEmpty()) {
                    mainHandler.post {
                        handleOverlaySilentRetry("No speech heard")
                    }
                    return@Thread
                }
            }
            SigmaWakeService.pauseMicAndAwaitRelease(420L)
            mainHandler.post { startOverlayRecognizer() }
        }.start()
    }

    private fun startOverlayRecognizer() {
        if (!isShowing) return
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            orbView?.setOrbState("idle")
            showCaption("Speech service unavailable", 2800L)
            resumeWakeServiceMic()
            return
        }

        try {
            speechRecognizer?.destroy()
            val sr = SpeechRecognizer.createSpeechRecognizer(this)
            speechRecognizer = sr
            sr.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    isRecognizing = true
                    orbView?.setOrbState("listening")
                    showCaption("Speak now...")
                }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onError(error: Int) {
                    isRecognizing = false
                    if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                        handleOverlaySilentRetry("No speech heard")
                        return
                    }
                    continuousSessionActive = false
                    pendingKeepListening = false
                    orbView?.setOrbState("idle")
                    resumeWakeServiceMic()
                    val msg = when (error) {
                        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Network error"
                        SpeechRecognizer.ERROR_AUDIO -> "Mic busy — tap again"
                        else -> "Voice error ($error)"
                    }
                    showCaption(msg, 2400L)
                }
                override fun onPartialResults(partialResults: Bundle?) {
                    val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim().orEmpty()
                    if (partial.isNotEmpty()) showCaption("> $partial")
                }
                override fun onResults(results: Bundle?) {
                    isRecognizing = false
                    val spoken = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()?.trim().orEmpty()
                    if (spoken.isEmpty()) {
                        handleOverlaySilentRetry("No speech heard")
                        return
                    }
                    silentRetryCount = 0
                    runOverlayCommand(spoken)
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
            orbView?.setOrbState("idle")
            resumeWakeServiceMic()
            showCaption("Tap orb again to speak", 2200L)
        }
    }

    private fun runOverlayCommand(text: String) {
        if (dictateToTypeMode) {
            dictateToTypeMode = false
            val a11y = SigmaAccessibilityService.instance
            if (a11y == null) {
                stopContinuousSession("Enable Sigma Remote Control in Accessibility to type", 2600L)
                return
            }
            val ok = a11y.typeText(text)
            showCaption(if (ok) "Typed: $text" else "Tap an input box first, then tap TYPE", 2400L)
            if (continuousSessionActive && isShowing) {
                val r = Runnable {
                    voiceRestartRunnable = null
                    if (isShowing && continuousSessionActive) beginOverlayVoiceSession()
                }
                voiceRestartRunnable = r
                mainHandler.postDelayed(r, 320L)
            } else {
                orbView?.setOrbState("idle")
                resumeWakeServiceMic()
            }
            return
        }
        orbView?.setOrbState("thinking")
        showCaption("Thinking...")
        Thread {
            val res = try {
                SigmaHeadlessEngine.execute(applicationContext, text)
            } catch (t: Throwable) {
                SigmaHeadlessEngine.CommandResult("Error: ${t.message ?: "failed"}", keepListening = continuousSessionActive)
            }
            mainHandler.post {
                if (!res.keepListening) {
                    continuousSessionActive = false
                }
                showCaption(res.reply)
                speakOverlayReply(res.reply, res.keepListening)
            }
        }.start()
    }

    private fun showOrb() {
        if (orbView != null) return
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager

        val pillW = dp(286)
        val pillH = dp(36)
        val view = DynamicPillView(this)

        val pillBg = GradientDrawable().apply {
            cornerRadius = dp(14).toFloat()
            setColor(Color.parseColor("#E80B0B0B"))
            setStroke(dp(1), Color.parseColor("#35F5F5F5"))
        }
        val cap = TextView(this).apply {
            background = pillBg
            setTextColor(Color.parseColor("#F5F5F5"))
            textSize = 12f
            maxLines = 3
            ellipsize = TextUtils.TruncateAt.END
            setPadding(dp(12), dp(8), dp(12), dp(8))
            visibility = View.GONE
            elevation = dp(6).toFloat()
        }

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val lp = WindowManager.LayoutParams(
            pillW,
            pillH,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = ((resources.displayMetrics.widthPixels - pillW) / 2).coerceAtLeast(dp(12))
            y = dp(10)
        }

        val capLp = WindowManager.LayoutParams(
            dp(220),
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = ((resources.displayMetrics.widthPixels - dp(220)) / 2).coerceAtLeast(dp(12))
            y = lp.y + pillH + dp(8)
        }

        var downX = 0f
        var downY = 0f
        var initX = 0
        var initY = 0
        var moved = false
        var longPressed = false
        val longPressRunnable = Runnable {
            if (!moved) {
                longPressed = true
                pulseTinyVibration()
                openFullApp(wake = false)
            }
        }

        view.setOnTouchListener { v, ev ->
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.rawX
                    downY = ev.rawY
                    initX = lp.x
                    initY = lp.y
                    moved = false
                    longPressed = false
                    mainHandler.postDelayed(longPressRunnable, 600L)
                    v.animate().scaleX(0.90f).scaleY(0.90f).setDuration(80).start()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - downX).toInt()
                    val dy = (ev.rawY - downY).toInt()
                    if (abs(dx) > 10 || abs(dy) > 10) {
                        moved = true
                        mainHandler.removeCallbacks(longPressRunnable)
                    }
                    lp.x = initX + dx
                    lp.y = initY + dy
                    try { windowManager?.updateViewLayout(v, lp) } catch (_: Throwable) {}
                    if (cap.visibility == View.VISIBLE) syncCaptionPosition()
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    mainHandler.removeCallbacks(longPressRunnable)
                    v.animate().scaleX(1f).scaleY(1f).setDuration(120).start()
                    if (ev.action == MotionEvent.ACTION_UP && !moved && !longPressed) {
                        handleOrbTap()
                    }
                    true
                }
                else -> false
            }
        }

        try {
            windowManager?.addView(cap, capLp)
            windowManager?.addView(view, lp)
            captionView = cap
            captionParams = capLp
            orbView = view
            orbParams = lp
            isShowing = true
        } catch (_: Throwable) {
            isShowing = false
        }
    }

    private fun makePilotBtn(label: String, isAccent: Boolean = false, onClick: () -> Unit): TextView {
        val bg = GradientDrawable().apply {
            cornerRadius = dp(12).toFloat()
            if (isAccent) {
                setColor(Color.parseColor("#F5F5F5"))
            } else {
                setColor(Color.parseColor("#18181D"))
                setStroke(dp(1), Color.parseColor("#2CF5F5F5"))
            }
        }
        return TextView(this).apply {
            text = label
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor(if (isAccent) "#0B0B0B" else "#F5F5F5"))
            background = bg
            setPadding(dp(9), dp(6), dp(9), dp(6))
            gravity = Gravity.CENTER
            setOnClickListener {
                pulseTinyVibration()
                onClick()
            }
        }
    }

    private fun showPilotBar() {
        if (pilotBarView != null) return
        windowManager = windowManager ?: (getSystemService(WINDOW_SERVICE) as WindowManager)
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val barBg = GradientDrawable().apply {
            cornerRadius = dp(18).toFloat()
            setColor(Color.parseColor("#EC0B0B0B"))
            setStroke(dp(1), Color.parseColor("#3AF5F5F5"))
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = barBg
            setPadding(dp(8), dp(6), dp(8), dp(6))
            elevation = dp(8).toFloat()
        }

        val gap = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
            marginStart = dp(5)
        }

        val dragTitle = TextView(this).apply {
            text = "PILOT"
            textSize = 10f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#9CA3AF"))
            setPadding(dp(4), 0, dp(4), 0)
        }
        val upBtn = makePilotBtn("▲") { SigmaAccessibilityService.instance?.performScroll(down = false) }
        val downBtn = makePilotBtn("▼") { SigmaAccessibilityService.instance?.performScroll(down = true) }
        val backBtn = makePilotBtn("◀") { SigmaAccessibilityService.instance?.performBack() }
        val enterBtn = makePilotBtn("↵") { SigmaAccessibilityService.instance?.pressEnterOrSubmit() }
        val typeBtn = makePilotBtn("TYPE", isAccent = true) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                openFullApp(wake = true)
                return@makePilotBtn
            }
            dictateToTypeMode = true
            showCaption("Speak text to type...", 4000L)
            if (!isCapturingAudio && !isRecognizing) beginOverlayVoiceSession()
        }
        val micBtn = makePilotBtn("MIC") {
            dictateToTypeMode = false
            handleOrbTap()
        }
        val stopBtn = makePilotBtn("STOP") {
            SigmaPilotEngine.requestStop()
            dictateToTypeMode = false
            stopContinuousSession("Pilot stopped", 1800L)
            hidePilotBar()
        }

        bar.addView(dragTitle)
        bar.addView(upBtn, gap)
        bar.addView(downBtn, gap)
        bar.addView(backBtn, gap)
        bar.addView(enterBtn, gap)
        bar.addView(typeBtn, gap)
        bar.addView(micBtn, gap)
        bar.addView(stopBtn, gap)

        val barLp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            x = 0
            y = dp(42)
        }

        var dX = 0f
        var dY = 0f
        var iX = 0
        var iY = 0
        bar.setOnTouchListener { v, ev ->
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    dX = ev.rawX; dY = ev.rawY; iX = barLp.x; iY = barLp.y; true
                }
                MotionEvent.ACTION_MOVE -> {
                    barLp.x = iX + (ev.rawX - dX).toInt()
                    barLp.y = iY + (ev.rawY - dY).toInt()
                    try { windowManager?.updateViewLayout(v, barLp) } catch (_: Throwable) {}
                    true
                }
                else -> false
            }
        }

        try {
            windowManager?.addView(bar, barLp)
            pilotBarView = bar
            isPilotBarShowing = true
        } catch (_: Throwable) {
            isPilotBarShowing = false
        }
    }

    private fun hidePilotBar() {
        val bar = pilotBarView
        pilotBarView = null
        isPilotBarShowing = false
        if (bar != null) {
            try { windowManager?.removeView(bar) } catch (_: Throwable) {}
        }
    }

    private fun removeOrb() {
        hidePilotBar()
        hideCaptionRunnable?.let { mainHandler.removeCallbacks(it) }
        val v = orbView
        val c = captionView
        orbView = null
        captionView = null
        isShowing = false
        if (v != null) {
            v.stopAnim()
            try { windowManager?.removeView(v) } catch (_: Throwable) {}
        }
        if (c != null) {
            try { windowManager?.removeView(c) } catch (_: Throwable) {}
        }
    }

    private class DynamicPillView(context: Context) : View(context) {
        private val handler = Handler(Looper.getMainLooper())
        private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
        }
        private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#F5F5F5")
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(235, 20, 22, 25)
        }
        private val batBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = Color.argb(215, 126, 132, 140)
        }
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#F5F5F5")
        }
        private val nubPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#7D828A")
        }
        private val pillRect = RectF()
        private val batRect = RectF()
        private val nubRect = RectF()
        private val waveRect = RectF()
        private val clipPath = Path()
        private val dayFmt = SimpleDateFormat("EEE d", Locale.ENGLISH)
        private val timeFmt = SimpleDateFormat("h:mm a", Locale.ENGLISH)
        private val waveWeights = floatArrayOf(
            0.16f, 0.24f, 0.16f, 0.42f, 0.78f, 1.00f, 0.56f, 0.34f,
            0.22f, 0.48f, 0.92f, 0.72f, 0.42f, 0.24f, 0.16f
        )

        private var startMs = System.currentTimeMillis()
        private var stateName = "idle"
        private var activeState = false
        private var running = false
        private var batteryPct = 100
        private var lastBatReadMs = 0L

        @Suppress("UNUSED_PARAMETER")
        fun setTheme(name: String) {
            invalidate()
        }

        private val ticker = object : Runnable {
            override fun run() {
                if (!running) return
                invalidate()
                handler.postDelayed(this, if (activeState) 45L else 1000L)
            }
        }

        fun setOrbState(state: String) {
            stateName = state.lowercase()
            activeState = stateName in setOf("listening", "thinking", "speaking")
            invalidate()
        }

        override fun onAttachedToWindow() {
            super.onAttachedToWindow()
            running = true
            handler.post(ticker)
        }

        override fun onDetachedFromWindow() {
            stopAnim()
            super.onDetachedFromWindow()
        }

        fun stopAnim() {
            running = false
            handler.removeCallbacks(ticker)
        }

        private fun refreshBatteryIfNeeded() {
            val now = System.currentTimeMillis()
            if (now - lastBatReadMs < 5000L && lastBatReadMs != 0L) return
            lastBatReadMs = now
            try {
                val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
                val cap = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
                if (cap in 0..100) {
                    batteryPct = cap
                    return
                }
                val bIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                val lvl = bIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
                val scale = bIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
                if (lvl >= 0 && scale > 0) {
                    batteryPct = ((lvl * 100f) / scale).toInt().coerceIn(0, 100)
                }
            } catch (_: Throwable) {}
        }

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0f || h <= 0f) return

            refreshBatteryIfNeeded()
            val d = context.resources.displayMetrics.density
            val pad = 2f * d
            pillRect.set(pad, pad, w - pad, h - pad)
            val rad = pillRect.height() / 2f

            val t = (System.currentTimeMillis() - startMs) / 1000f
            val pulse = if (activeState) 0.55f + 0.45f * sin(t * 4.2f) else 0f

            // Matte black capsule fill (#080808)
            bgPaint.color = Color.argb(248, 8, 8, 8)
            canvas.drawRoundRect(pillRect, rad, rad, bgPaint)

            // Crisp hairline border
            borderPaint.strokeWidth = if (activeState) 1.4f * d else 1.0f * d
            borderPaint.color = if (activeState) {
                Color.argb((130 + pulse * 115).toInt().coerceIn(0, 255), 245, 245, 245)
            } else {
                Color.argb(110, 128, 134, 142)
            }
            canvas.drawRoundRect(pillRect, rad, rad, borderPaint)

            textPaint.textSize = 11f * d
            val fm = textPaint.fontMetrics
            val textBaseline = pillRect.centerY() - (fm.ascent + fm.descent) / 2f

            val leftX = pillRect.left + 13f * d
            val nowDate = Date()
            val clockText = "${dayFmt.format(nowDate)} \u00B7 ${timeFmt.format(nowDate)}"
            val clockW = textPaint.measureText(clockText)
            textPaint.textAlign = Paint.Align.LEFT
            canvas.drawText(clockText, leftX, textBaseline, textPaint)

            // Right: outlined horizontal rounded battery bar + integer percent
            val pctText = batteryPct.toString()
            val pctWidth = textPaint.measureText(pctText)
            val rightEdge = pillRect.right - 13f * d
            textPaint.textAlign = Paint.Align.RIGHT
            canvas.drawText(pctText, rightEdge, textBaseline, textPaint)

            val batW = 18.5f * d
            val batH = 10f * d
            val batTop = pillRect.centerY() - batH / 2f
            val batRight = rightEdge - pctWidth - 6.5f * d
            val batLeft = batRight - batW
            batRect.set(batLeft, batTop, batRight, batTop + batH)

            val batRad = 2.6f * d
            canvas.drawRoundRect(batRect, batRad, batRad, trackPaint)

            val fillW = (batW * (batteryPct / 100f)).coerceAtLeast(2f * d)
            canvas.save()
            clipPath.reset()
            clipPath.addRoundRect(batRect, batRad, batRad, Path.Direction.CW)
            canvas.clipPath(clipPath)
            canvas.drawRect(batLeft, batTop, batLeft + fillW, batTop + batH, fillPaint)
            canvas.restore()

            batBorderPaint.strokeWidth = 0.9f * d
            canvas.drawRoundRect(batRect, batRad, batRad, batBorderPaint)

            val nubW = 1.6f * d
            val nubH = 4f * d
            nubRect.set(
                batRight + 1.4f * d,
                pillRect.centerY() - nubH / 2f,
                batRight + 1.4f * d + nubW,
                pillRect.centerY() + nubH / 2f
            )
            canvas.drawRoundRect(nubRect, 0.8f * d, 0.8f * d, nubPaint)

            // Middle: crisp silver-white vertical equalizer waveform between clock & battery
            val n = waveWeights.size
            val availW = (batLeft - 6f * d - (leftX + clockW + 6f * d)).coerceAtLeast(28f * d)
            val step = (availW / n).coerceAtMost(4.2f * d)
            val barW = (step * 0.46f).coerceAtLeast(1.4f * d)
            val totalWaveW = (n - 1) * step + barW
            val waveX0 = leftX + clockW + 6f * d + (availW - totalWaveW) / 2f
            val maxBarH = pillRect.height() * 0.50f

            fillPaint.alpha = if (activeState) 255 else 235
            for (i in 0 until n) {
                var amp = waveWeights[i]
                when (stateName) {
                    "listening" -> {
                        val mod = 0.55f + 0.55f * abs(sin(t * 6.5f + i * 0.55f))
                        amp = (amp * mod + 0.12f).coerceIn(0.16f, 1.0f)
                    }
                    "speaking" -> {
                        val mod = 0.45f + 0.65f * abs(sin(t * 8.2f + i * 0.72f))
                        amp = (amp * mod + 0.15f).coerceIn(0.16f, 1.0f)
                    }
                    "thinking" -> {
                        val ripple = 0.35f + 0.65f * sin(t * 7.8f - i * 0.5f).coerceAtLeast(0f)
                        amp = (0.22f + 0.78f * ripple * amp).coerceIn(0.16f, 1.0f)
                    }
                }
                val bh = (maxBarH * amp).coerceAtLeast(barW)
                val bx = waveX0 + i * step
                val by = pillRect.centerY() - bh / 2f
                waveRect.set(bx, by, bx + barW, by + bh)
                canvas.drawRoundRect(waveRect, barW / 2f, barW / 2f, fillPaint)
            }
            fillPaint.alpha = 255
        }
    }
}
