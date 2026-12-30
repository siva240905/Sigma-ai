package com.example.sigma

import android.Manifest
import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.provider.ContactsContract
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.speech.tts.TextToSpeech
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

object SigmaNotifyConfig {
    const val PREFS = "sigma_notify_prefs"
    const val KEY_ENABLED = "enabled"
    const val KEY_AUTO_ATTEND = "auto_attend_enabled"
    const val KEY_LAPTOP_URL = "laptop_url"
    const val KEY_SECRET = "secret"
    const val KEY_WA_ENABLED = "wa_enabled"
    const val KEY_IG_ENABLED = "ig_enabled"

    private const val DEDUP_WINDOW_MS = 5_000L
    private const val MAX_RETRIES = 2
    private val sendExecutor = Executors.newSingleThreadExecutor()
    private val recentKeys = ConcurrentHashMap<String, Long>()

    fun isEnabled(ctx: Context): Boolean =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    fun isAutoAttendEnabled(ctx: Context): Boolean =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_AUTO_ATTEND, false)

    fun setEnabled(ctx: Context, enabled: Boolean) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ENABLED, enabled)
            .apply()
    }

    fun getLaptopUrl(ctx: Context): String =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_LAPTOP_URL, "") ?: ""

    fun getSecret(ctx: Context): String =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_SECRET, "") ?: ""

    fun isWhatsAppEnabled(ctx: Context): Boolean =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_WA_ENABLED, true)

    fun isInstagramEnabled(ctx: Context): Boolean =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_IG_ENABLED, true)

    fun saveSettings(
        ctx: Context,
        enabled: Boolean,
        laptopUrl: String,
        secret: String,
        waEnabled: Boolean,
        igEnabled: Boolean,
        autoAttendEnabled: Boolean = isAutoAttendEnabled(ctx)
    ) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ENABLED, enabled)
            .putBoolean(KEY_AUTO_ATTEND, autoAttendEnabled)
            .putString(KEY_LAPTOP_URL, laptopUrl.trim())
            .putString(KEY_SECRET, secret.trim())
            .putBoolean(KEY_WA_ENABLED, waEnabled)
            .putBoolean(KEY_IG_ENABLED, igEnabled)
            .apply()
    }

    fun isAccessGranted(ctx: Context): Boolean {
        val enabled = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners") ?: return false
        val me = ComponentName(ctx, SigmaNotificationListenerService::class.java).flattenToString()
        return enabled.contains(me) || enabled.contains("${ctx.packageName}/")
    }

    fun normalizeEndpoint(rawInput: String): String {
        val trimmed = rawInput.trim().trimEnd('/')
        if (trimmed.isEmpty()) return ""
        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            trimmed
        } else {
            "http://$trimmed"
        }
        return when {
            withScheme.endsWith("/api/notify", ignoreCase = true) -> withScheme
            Regex("^https?://[^/]+$").matches(withScheme) -> {
                val hostPort = withScheme.substringAfter("://")
                if (hostPort.contains(':')) "$withScheme/api/notify" else "$withScheme:4242/api/notify"
            }
            else -> "$withScheme/api/notify"
        }
    }

    fun isDuplicateAndRemember(app: String, title: String, text: String, now: Long = System.currentTimeMillis()): Boolean {
        if (recentKeys.size > 60) {
            for ((k, ts) in recentKeys) {
                if (now - ts > DEDUP_WINDOW_MS) recentKeys.remove(k)
            }
        }
        val key = "${app.lowercase()}|${title.lowercase()}|${text.lowercase()}"
        val prev = recentKeys[key]
        if (prev != null && now - prev < DEDUP_WINDOW_MS) {
            return true
        }
        recentKeys[key] = now
        return false
    }

    fun isSavedContactCaller(ctx: Context, caller: String): Boolean {
        val clean = caller.trim()
        if (clean.isEmpty() || clean.startsWith("Unknown", ignoreCase = true)) return false
        val digits = clean.replace(Regex("[\\s+()-]"), "")
        // Raw unknown phone number without saved contact name -> do NOT auto-attend
        if (Regex("^\\d{6,}$").matches(digits)) return false

        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) {
            try {
                ctx.contentResolver.query(
                    ContactsContract.Contacts.CONTENT_URI,
                    arrayOf(ContactsContract.Contacts.DISPLAY_NAME_PRIMARY),
                    "${ContactsContract.Contacts.DISPLAY_NAME_PRIMARY} LIKE ?",
                    arrayOf("%$clean%"),
                    null
                )?.use { cur ->
                    if (cur.moveToFirst()) return true
                }
                return false
            } catch (_: Throwable) {}
        }
        // If READ_CONTACTS not granted, still block numeric unknown numbers cleanly while allowing named contacts
        return Regex("[a-zA-Z\\u0B80-\\u0BFF]{2,}").containsMatchIn(clean)
    }

    fun enqueueSend(endpoint: String, app: String, title: String, text: String, secret: String) {
        sendExecutor.execute {
            sendWithRetry(endpoint, app, title, text, secret)
        }
    }

    fun sendWithRetry(
        endpoint: String,
        app: String,
        title: String,
        text: String,
        secret: String
    ): Pair<Boolean, String> {
        val urlStr = normalizeEndpoint(endpoint)
        if (urlStr.isEmpty()) return false to "Laptop address empty"
        if (secret.isBlank()) return false to "Secret key empty"

        val body = JSONObject().apply {
            put("app", app)
            put("title", title)
            put("text", text)
            put("secret", secret.trim())
            put("source", "phone")
        }.toString()

        var lastError = "Failed"
        for (attempt in 0..MAX_RETRIES) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 4000
                    readTimeout = 4000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(body)
                    writer.flush()
                }
                val code = conn.responseCode
                if (code in 200..299) {
                    return true to "Sent ($code)"
                }
                lastError = "HTTP $code"
                if (code == 401 || code == 403 || code == 400) {
                    return false to "Rejected ($code - check secret)"
                }
            } catch (t: Throwable) {
                lastError = t.message ?: t.javaClass.simpleName
            } finally {
                try { conn?.disconnect() } catch (_: Throwable) {}
            }
            if (attempt < MAX_RETRIES) {
                try {
                    Thread.sleep(if (attempt == 0) 800L else 1600L)
                } catch (_: InterruptedException) {
                    return false to lastError
                }
            }
        }
        return false to lastError
    }
}

class SigmaNotificationListenerService : NotificationListenerService() {

    private val handler = Handler(Looper.getMainLooper())
    private val pendingCallRunnables = ConcurrentHashMap<String, Runnable>()
    private val callWorkers = Executors.newSingleThreadExecutor()
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false

    override fun onCreate() {
        super.onCreate()
        try {
            tts = TextToSpeech(applicationContext) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    ttsReady = true
                    try {
                        tts?.language = Locale.US
                        tts?.setSpeechRate(1.03f)
                        val attrs = AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                        tts?.setAudioAttributes(attrs)
                    } catch (_: Throwable) {}
                }
            }
        } catch (_: Throwable) {}
    }

    override fun onDestroy() {
        for (r in pendingCallRunnables.values) handler.removeCallbacks(r)
        pendingCallRunnables.clear()
        try { tts?.stop(); tts?.shutdown() } catch (_: Throwable) {}
        tts = null
        super.onDestroy()
    }

    private fun reportToLaptop(app: String, title: String, text: String) {
        val endpoint = SigmaNotifyConfig.getLaptopUrl(applicationContext)
        val secret = SigmaNotifyConfig.getSecret(applicationContext)
        if (endpoint.isNotBlank() && secret.isNotBlank()) {
            SigmaNotifyConfig.enqueueSend(endpoint, app, title, text, secret)
        }
    }

    private fun findAnswerAction(notif: Notification): Notification.Action? {
        val actions = notif.actions ?: return null
        return actions.firstOrNull { act ->
            val lbl = act.title?.toString()?.trim()?.lowercase().orEmpty()
            (lbl.contains("answer") || lbl.contains("accept")) && !lbl.contains("decline") && !lbl.contains("reject")
        }
    }

    private fun isIncomingWhatsAppCall(notif: Notification, title: String, text: String): Boolean {
        val actions = notif.actions
        val hasAnswerAndDecline = actions != null &&
            actions.any { it.title?.toString()?.contains("answer", ignoreCase = true) == true || it.title?.toString()?.contains("accept", ignoreCase = true) == true } &&
            actions.any { it.title?.toString()?.contains("decline", ignoreCase = true) == true || it.title?.toString()?.contains("reject", ignoreCase = true) == true }
        val combined = "$title $text".lowercase()
        return notif.category == Notification.CATEGORY_CALL || hasAnswerAndDecline || combined.contains("incoming voice call") || combined.contains("incoming video call")
    }

    private fun attemptAutoAttendCall(sbn: StatusBarNotification, caller: String, isVideo: Boolean) {
        val notif = sbn.notification ?: return
        if (isVideo) {
            reportToLaptop("WhatsApp", caller, "Incoming Video Call (not auto-attended)")
            return
        }
        if (!SigmaNotifyConfig.isSavedContactCaller(applicationContext, caller)) {
            reportToLaptop("WhatsApp", caller, "Incoming call from unsaved/unknown number (skipped)")
            return
        }

        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (am != null && am.mode == AudioManager.MODE_IN_COMMUNICATION) {
            // User already picked up another call or this call manually
            return
        }

        val key = sbn.key ?: "${sbn.packageName}:$caller"
        if (pendingCallRunnables.containsKey(key)) return

        val runnable = Runnable {
            pendingCallRunnables.remove(key)
            val liveAm = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (liveAm != null && liveAm.mode == AudioManager.MODE_IN_COMMUNICATION) return@Runnable
            if (!SigmaNotifyConfig.isAutoAttendEnabled(applicationContext)) return@Runnable

            callWorkers.execute {
                var answered = false
                // Method 1: Notification "Answer" action button first
                val ansAction = findAnswerAction(notif)
                if (ansAction?.actionIntent != null) {
                    try {
                        ansAction.actionIntent.send()
                        Thread.sleep(1100L)
                        val modeAfter = (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)?.mode
                        if (modeAfter == AudioManager.MODE_IN_COMMUNICATION || SigmaAccessibilityService.instance?.isWhatsAppCallConnectedOnScreen() == true) {
                            answered = true
                        }
                    } catch (_: Throwable) {}
                }

                // Method 2: Accessibility Service button click / upward swipe (never hardcoded pixels) + 1 retry
                if (!answered) {
                    val acc = SigmaAccessibilityService.instance
                    if (acc != null) {
                        for (attempt in 1..2) {
                            val clicked = acc.clickNodeByText("Answer") || acc.clickNodeByText("Accept")
                            if (!clicked) {
                                acc.swipeNodeUp("Answer") || acc.swipeNodeUp("Accept")
                            }
                            Thread.sleep(1100L)
                            val modeNow = (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)?.mode
                            if (modeNow == AudioManager.MODE_IN_COMMUNICATION || acc.isWhatsAppCallConnectedOnScreen()) {
                                answered = true
                                break
                            }
                        }
                    }
                }

                if (!answered) {
                    reportToLaptop("WhatsApp", caller, "Enakku call attend panna mudiyala machan")
                    return@execute
                }

                // Immediate < 1s pre-warmed greeting into speakerphone/call audio
                if (ttsReady && tts != null) {
                    try {
                        tts?.speak(
                            "Hello, naan Sigma, Sivakumar-oda assistant. Avaru ippo busy-a irukkaaru. Neenga sollunga, naan avarkitta solliduren.",
                            TextToSpeech.QUEUE_FLUSH,
                            null,
                            "sigma_auto_attend_${System.currentTimeMillis()}"
                        )
                    } catch (_: Throwable) {}
                }
                reportToLaptop("WhatsApp", caller, "Sigma auto-attended incoming WhatsApp voice call from $caller")
            }
        }
        pendingCallRunnables[key] = runnable
        // Wait 2 rings / 4 seconds before touching the call
        handler.postDelayed(runnable, 4_000L)
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        val key = sbn?.key ?: return
        val r = pendingCallRunnables.remove(key) ?: return
        handler.removeCallbacks(r)
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val statusBarNotif = sbn ?: return
        val pkg = statusBarNotif.packageName ?: return
        val isWa = pkg == "com.whatsapp" || pkg == "com.whatsapp.w4b"
        val isIg = pkg == "com.instagram.android"
        if (!isWa && !isIg) return

        val notif = statusBarNotif.notification ?: return
        val extras = notif.extras ?: return
        val title = (
            extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)
                ?: extras.getCharSequence(Notification.EXTRA_TITLE)
            )?.toString()?.trim().orEmpty()
        val text = (
            extras.getCharSequence(Notification.EXTRA_BIG_TEXT)
                ?: extras.getCharSequence(Notification.EXTRA_TEXT)
                ?: extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT)
            )?.toString()?.trim().orEmpty()

        // Check Auto Attend for incoming WhatsApp calls independently of message monitor
        if (isWa && isIncomingWhatsAppCall(notif, title, text) && SigmaNotifyConfig.isAutoAttendEnabled(applicationContext)) {
            val isVideo = "$title $text".contains("video", ignoreCase = true)
            attemptAutoAttendCall(statusBarNotif, title, isVideo)
            return
        }

        if (!SigmaNotifyConfig.isEnabled(applicationContext)) return
        val endpoint = SigmaNotifyConfig.getLaptopUrl(applicationContext)
        val secret = SigmaNotifyConfig.getSecret(applicationContext)
        if (endpoint.isBlank() || secret.isBlank()) return

        val appLabel = when {
            isWa -> {
                if (!SigmaNotifyConfig.isWhatsAppEnabled(applicationContext)) return
                "WhatsApp"
            }
            isIg -> {
                if (!SigmaNotifyConfig.isInstagramEnabled(applicationContext)) return
                "Instagram"
            }
            else -> return
        }

        if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        if ((notif.flags and Notification.FLAG_ONGOING_EVENT) != 0) return
        if (title.isEmpty() && text.isEmpty()) return
        if (SigmaNotifyConfig.isDuplicateAndRemember(appLabel, title, text)) return

        SigmaNotifyConfig.enqueueSend(endpoint, appLabel, title, text, secret)
    }
}
