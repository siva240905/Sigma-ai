package com.example.sigma

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

object SigmaNotifyConfig {
    const val PREFS = "sigma_notify_prefs"
    const val KEY_ENABLED = "enabled"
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
        igEnabled: Boolean
    ) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ENABLED, enabled)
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

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val statusBarNotif = sbn ?: return
        if (!SigmaNotifyConfig.isEnabled(applicationContext)) return

        val endpoint = SigmaNotifyConfig.getLaptopUrl(applicationContext)
        val secret = SigmaNotifyConfig.getSecret(applicationContext)
        if (endpoint.isBlank() || secret.isBlank()) return

        val pkg = statusBarNotif.packageName ?: return
        val appLabel = when (pkg) {
            "com.whatsapp", "com.whatsapp.w4b" -> {
                if (!SigmaNotifyConfig.isWhatsAppEnabled(applicationContext)) return
                "WhatsApp"
            }
            "com.instagram.android" -> {
                if (!SigmaNotifyConfig.isInstagramEnabled(applicationContext)) return
                "Instagram"
            }
            else -> return
        }

        val notif = statusBarNotif.notification ?: return
        if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        if ((notif.flags and Notification.FLAG_ONGOING_EVENT) != 0) return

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

        if (title.isEmpty() && text.isEmpty()) return
        if (SigmaNotifyConfig.isDuplicateAndRemember(appLabel, title, text)) return

        SigmaNotifyConfig.enqueueSend(endpoint, appLabel, title, text, secret)
    }
}
