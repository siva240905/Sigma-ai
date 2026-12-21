package com.example.sigma

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.AlarmClock
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.view.KeyEvent
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlin.math.roundToInt

object SigmaHeadlessEngine {

    const val KEY_SYNCED_CONFIG = "synced_mobile_config"

    data class CommandResult(
        val reply: String,
        val keepListening: Boolean = false
    )

    data class SyncedContact(val name: String, val phone: String, val email: String)

    private val memoryTurns = mutableListOf<Pair<String, String>>()

    fun saveSyncedConfig(context: Context, json: String) {
        context.getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_SYNCED_CONFIG, json)
            .apply()
    }

    private fun loadConfig(context: Context): JSONObject {
        val raw = context.getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
            .getString(KEY_SYNCED_CONFIG, "") ?: ""
        return try {
            if (raw.isNotBlank()) JSONObject(raw) else JSONObject()
        } catch (_: Throwable) {
            JSONObject()
        }
    }

    fun isTtsEnabled(context: Context): Boolean {
        val s = loadConfig(context).optJSONObject("settings")
        return s?.optBoolean("ttsEnabled", true) ?: true
    }

    fun getPcUrl(context: Context): String {
        val s = loadConfig(context).optJSONObject("settings")
        return (s?.optString("pcUrl", "") ?: "").trim().trimEnd('/')
    }

    fun getPcPin(context: Context): String {
        val s = loadConfig(context).optJSONObject("settings")
        return (s?.optString("pcPin", "3757") ?: "3757").trim()
    }

    fun hasTranscriptionRoute(context: Context): Boolean {
        val s = loadConfig(context).optJSONObject("settings") ?: return false
        val hasGem = s.optString("geminiApiKey", "").trim().isNotEmpty()
        val hasPc = s.optString("pcUrl", "").trim().isNotEmpty()
        val hasCloudPin = s.optString("pcPin", "").trim().isNotEmpty()
        return hasGem || hasPc || hasCloudPin
    }

    fun openPcOrLanConnection(urlStr: String): HttpURLConnection {
        val url = URL(urlStr)
        val conn = url.openConnection() as HttpURLConnection
        val host = url.host ?: ""
        val isLanIp = host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("172.") || host == "127.0.0.1"
        if (conn is HttpsURLConnection && isLanIp) {
            val tm = arrayOf<TrustManager>(object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
            })
            val sc = SSLContext.getInstance("TLS")
            sc.init(null, tm, SecureRandom())
            conn.sslSocketFactory = sc.socketFactory
            conn.hostnameVerifier = HostnameVerifier { _, _ -> true }
        }
        return conn
    }

    fun transcribeAudioWav(context: Context, wavBytes: ByteArray): String? {
        if (wavBytes.size <= 44) return ""
        val cfg = loadConfig(context)
        val settings = cfg.optJSONObject("settings") ?: JSONObject()
        val b64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)

        val apiKey = settings.optString("geminiApiKey", "").trim()
        if (apiKey.isNotEmpty()) {
            val payload = JSONObject().apply {
                put(
                    "contents",
                    JSONArray().put(
                        JSONObject().put("role", "user").put(
                            "parts",
                            JSONArray()
                                .put(JSONObject().put("text", "Transcribe the spoken user voice command accurately as plain text only. If silent or noise only, return empty string."))
                                .put(JSONObject().put("inlineData", JSONObject().put("mimeType", "audio/wav").put("data", b64)))
                        )
                    )
                )
            }.toString()
            val url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${URLEncoder.encode(apiKey, "UTF-8")}"
            val (code, resp) = httpPostJson(url, payload, timeoutMs = 8000)
            if (code in 200..299) {
                val txt = try {
                    JSONObject(resp).optJSONArray("candidates")?.optJSONObject(0)
                        ?.optJSONObject("content")?.optJSONArray("parts")?.optJSONObject(0)
                        ?.optString("text", "")?.trim()
                } catch (_: Throwable) { null }
                if (txt != null) return txt
            }
        }

        val pcUrl = settings.optString("pcUrl", "").trim().trimEnd('/')
        val pcPin = settings.optString("pcPin", "3757").trim()
        if (pcUrl.isNotEmpty()) {
            val pcPayload = JSONObject().put("audioBase64", b64).put("mimeType", "audio/wav").put("source", "phone").toString()
            val (code, resp) = httpPostJson("$pcUrl/api/voice/audio", pcPayload, if (pcPin.isNotEmpty()) mapOf("x-sigma-pin" to pcPin) else emptyMap(), 8000)
            if (code in 200..299) {
                val txt = try { JSONObject(resp).optString("transcript", "").trim() } catch (_: Throwable) { null }
                if (!txt.isNullOrEmpty()) return txt
            }
        }

        if (pcPin.isNotEmpty()) {
            val cloudPayload = JSONObject().put("action", "transcribe").put("audioBase64", b64).put("mimeType", "audio/wav").toString()
            val (code, resp) = httpPostJson(
                "https://sigma-ai-sigma-mobile.vercel.app/api/brain",
                cloudPayload,
                mapOf("x-sigma-pin" to pcPin),
                9000
            )
            if (code in 200..299) {
                val txt = try { JSONObject(resp).optString("transcript", "").trim() } catch (_: Throwable) { null }
                if (txt != null) return txt
            }
        }

        return null
    }

    private fun loadContacts(cfg: JSONObject): List<SyncedContact> {
        val arr = cfg.optJSONArray("contacts") ?: return emptyList()
        val list = mutableListOf<SyncedContact>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val name = o.optString("name", "").trim()
            val phone = o.optString("phone", "").trim()
            val email = o.optString("email", "").trim()
            if (name.isNotEmpty() && (phone.isNotEmpty() || email.isNotEmpty())) {
                list.add(SyncedContact(name, phone, email))
            }
        }
        return list
    }

    private fun findContact(contacts: List<SyncedContact>, rawQuery: String): SyncedContact? {
        val q = rawQuery.trim().lowercase()
        if (q.isEmpty()) return null
        return contacts.firstOrNull { it.name.lowercase() == q }
            ?: contacts.firstOrNull { it.name.lowercase().startsWith(q) }
            ?: contacts.firstOrNull { it.name.lowercase().contains(q) }
            ?: contacts.firstOrNull { q.contains(it.name.lowercase().split(Regex("\\s+")).firstOrNull() ?: "") }
    }

    private fun openInstalledApp(context: Context, rawName: String, fallbackUrl: String = ""): Boolean {
        val q = rawName.trim().lowercase()
        if (q.isNotEmpty()) {
            try {
                val pm = context.packageManager
                val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                val apps = pm.queryIntentActivities(mainIntent, 0)
                val matched = apps.firstOrNull {
                    it.loadLabel(pm).toString().trim().lowercase() == q
                } ?: apps.firstOrNull {
                    it.loadLabel(pm).toString().trim().lowercase().startsWith(q)
                } ?: apps.firstOrNull {
                    it.loadLabel(pm).toString().trim().lowercase().contains(q)
                }
                if (matched != null) {
                    val launch = pm.getLaunchIntentForPackage(matched.activityInfo.packageName)
                    if (launch != null) {
                        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        context.startActivity(launch)
                        return true
                    }
                }
            } catch (_: Throwable) {}
        }
        if (fallbackUrl.isNotBlank()) {
            return try {
                val i = Intent(Intent.ACTION_VIEW, Uri.parse(fallbackUrl)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
        }
        return false
    }

    private fun setFlashlight(context: Context, on: Boolean): Boolean {
        return try {
            val cm = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            for (id in cm.cameraIdList) {
                if (cm.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true) {
                    cm.setTorchMode(id, on)
                    return true
                }
            }
            false
        } catch (_: Throwable) {
            false
        }
    }

    private fun adjustVolume(context: Context, op: String): Boolean {
        return try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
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

    private fun setRinger(context: Context, mode: String): String {
        return try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            am.ringerMode = when (mode.lowercase()) {
                "silent" -> AudioManager.RINGER_MODE_SILENT
                "vibrate" -> AudioManager.RINGER_MODE_VIBRATE
                else -> AudioManager.RINGER_MODE_NORMAL
            }
            "ok"
        } catch (_: SecurityException) {
            try {
                context.startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Throwable) {}
            "permission"
        } catch (_: Throwable) {
            "error"
        }
    }

    private fun sendMediaKey(context: Context, op: String): Boolean {
        return try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val code = when (op) {
                "next" -> KeyEvent.KEYCODE_MEDIA_NEXT
                "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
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

    private fun getHealthReport(context: Context): String {
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val charging = bm.isCharging

        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mem = ActivityManager.MemoryInfo()
        am.getMemoryInfo(mem)
        val availGb = ((mem.availMem / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0
        val totalGb = ((mem.totalMem / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0

        val stat = StatFs(Environment.getDataDirectory().path)
        val freeStorage = ((stat.availableBytes / (1024.0 * 1024.0 * 1024.0)) * 10.0).roundToInt() / 10.0

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        val net = when {
            caps == null -> "Offline"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "Mobile Data"
            else -> "Online"
        }
        return "Battery $pct% (${if (charging) "charging" else "on battery"}), RAM $availGb of $totalGb GB free, Storage $freeStorage GB free, $net."
    }

    private fun httpGetJson(urlStr: String, timeoutMs: Int = 5500): String? {
        return try {
            val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("User-Agent", "SigmaAndroid/1.0")
            }
            if (conn.responseCode !in 200..299) return null
            conn.inputStream.bufferedReader().use { it.readText() }
        } catch (_: Throwable) {
            null
        }
    }

    private fun httpPostJson(urlStr: String, body: String, headers: Map<String, String> = emptyMap(), timeoutMs: Int = 9000): Pair<Int, String> {
        return try {
            val conn = openPcOrLanConnection(urlStr).apply {
                requestMethod = "POST"
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                headers.forEach { (k, v) -> setRequestProperty(k, v) }
            }
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            code to text
        } catch (t: Throwable) {
            0 to (t.message ?: "network error")
        }
    }

    private fun fetchWeather(city: String): String {
        val place = city.ifBlank { "Coimbatore" }
        val geoRaw = httpGetJson("https://geocoding-api.open-meteo.com/v1/search?name=${URLEncoder.encode(place, "UTF-8")}&count=1")
            ?: return "Weather lookup failed."
        val hit = JSONObject(geoRaw).optJSONArray("results")?.optJSONObject(0)
            ?: return "Could not find location $place."
        val lat = hit.optDouble("latitude")
        val lon = hit.optDouble("longitude")
        val name = hit.optString("name", place)
        val wRaw = httpGetJson("https://api.open-meteo.com/v1/forecast?latitude=$lat&longitude=$lon&current=temperature_2m,relative_humidity_2m,wind_speed_10m")
            ?: return "Weather service unavailable."
        val cur = JSONObject(wRaw).optJSONObject("current") ?: return "Weather data unavailable."
        return "Weather in $name: ${cur.optDouble("temperature_2m")}°C, humidity ${cur.optInt("relative_humidity_2m")}%, wind ${cur.optDouble("wind_speed_10m")} km/h."
    }

    private fun askGemini(input: String, settings: JSONObject, contacts: List<SyncedContact>, userName: String): String? {
        val apiKey = settings.optString("geminiApiKey", "").trim()
        if (apiKey.isEmpty()) return null
        val preferred = settings.optString("geminiModel", "gemini-3.1-flash-lite").ifBlank { "gemini-3.1-flash-lite" }
        val models = listOf(preferred, "gemini-3-flash-preview", "gemini-flash-lite-latest").distinct()

        val contents = JSONArray()
        for ((u, a) in memoryTurns.takeLast(6)) {
            contents.put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", u))))
            contents.put(JSONObject().put("role", "model").put("parts", JSONArray().put(JSONObject().put("text", a))))
        }
        contents.put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", input))))

        val sysText = buildString {
            append("You are Sigma, a concise J.A.R.V.I.S.-style voice assistant floating over the user's Android phone. ")
            append("User name: $userName. Current time: ${Date()}. ")
            val profile = settings.optString("profileText", "").trim()
            if (profile.isNotEmpty()) append("Profile: ${profile.take(400)}. ")
            if (contacts.isNotEmpty()) {
                append("Contacts sample: ${contacts.take(10).joinToString("; ") { "${it.name}[${it.phone}]" }}. ")
            }
            append("Keep voice answers crisp (1-3 sentences) and plain spoken text.")
        }

        val payload = JSONObject().apply {
            put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", sysText))))
            put("contents", contents)
            put("generationConfig", JSONObject().put("temperature", 0.6))
        }.toString()

        for (model in models) {
            val url = "https://generativelanguage.googleapis.com/v1beta/models/${URLEncoder.encode(model, "UTF-8")}:generateContent?key=${URLEncoder.encode(apiKey, "UTF-8")}"
            val (code, text) = httpPostJson(url, payload)
            if (code in 200..299) {
                val reply = try {
                    JSONObject(text).optJSONArray("candidates")?.optJSONObject(0)
                        ?.optJSONObject("content")?.optJSONArray("parts")?.optJSONObject(0)
                        ?.optString("text", "")?.trim()
                } catch (_: Throwable) { null }
                if (!reply.isNullOrEmpty()) {
                    memoryTurns.add(input to reply)
                    if (memoryTurns.size > 10) memoryTurns.removeAt(0)
                    return reply
                }
            }
            if (code !in setOf(404, 429, 500, 502, 503, 504)) break
        }
        return null
    }

    fun execute(context: Context, rawInput: String): CommandResult {
        val trimmed = rawInput.trim()
        val cfg = loadConfig(context)
        val settings = cfg.optJSONObject("settings") ?: JSONObject()
        val userName = settings.optString("userName", "Sivakumar").ifBlank { "Sivakumar" }
        val contacts = loadContacts(cfg)

        if (trimmed.isEmpty()) return CommandResult("Yes, $userName? I'm listening.", keepListening = true)

        if (Regex("^(?:hey\\s+|hi\\s+|ok\\s+|okay\\s+|yo\\s+)?sigma(?:\\s+(?:wake\\s+up|are\\s+you\\s+there))?[.!?]*$", RegexOption.IGNORE_CASE).matches(trimmed)) {
            return CommandResult("Yes, $userName? I'm listening.", keepListening = true)
        }

        val input = trimmed.replace(Regex("^(?:hey\\s+|ok\\s+|hi\\s+)?sigma[,:\\s]+", RegexOption.IGNORE_CASE), "").trim()
        val lower = input.lowercase().replace(Regex("[.!?]+$"), "").trim()

        // PC Remote command forward if in PC mode or user says "on pc"
        val pcUrl = settings.optString("pcUrl", "").trim().trimEnd('/')
        val explicitPc = Regex("\\b(?:on|in)\\s+(?:my\\s+|the\\s+)?(?:pc|laptop|computer|desktop)\\b|\\b(lock pc|top ram|shutdown sigma)\\b", RegexOption.IGNORE_CASE).containsMatchIn(input)
        if ((settings.optString("mode", "phone") == "pc" || explicitPc) && pcUrl.isNotEmpty()) {
            val pin = settings.optString("pcPin", "")
            val body = JSONObject().put("input", input).put("source", "phone").toString()
            val (code, resp) = httpPostJson("$pcUrl/api/command", body, if (pin.isNotEmpty()) mapOf("x-sigma-pin" to pin) else emptyMap(), 8000)
            if (code in 200..299) {
                val reply = try { JSONObject(resp).optString("reply", "Done on PC.") } catch (_: Throwable) { "Sent to PC." }
                return CommandResult(reply)
            }
        }

        if (Regex("\\b(what(?:'?s| is) the time|what time is it|current time|time now)\\b").containsMatchIn(lower)) {
            val t = SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date())
            return CommandResult("It is currently $t, $userName.")
        }

        if (Regex("\\b(what(?:'?s| is) (?:the |today'?s )?date|today'?s date)\\b").containsMatchIn(lower)) {
            val d = SimpleDateFormat("EEEE, MMMM d, yyyy", Locale.getDefault()).format(Date())
            return CommandResult("Today is $d, $userName.")
        }

        if (Regex("\\b(?:battery|phone\\s+health|phone\\s+status|device\\s+health|device\\s+status|ram\\s+usage|storage)\\b").containsMatchIn(lower) && !lower.contains("settings")) {
            return CommandResult(getHealthReport(context))
        }

        val flashMatch = Regex("^(?:turn\\s+)?(on|off)\\s+(?:the\\s+)?(?:flashlight|torch|flash)|^(?:flashlight|torch|flash)\\s+(on|off)$").find(lower)
        if (flashMatch != null) {
            val on = (flashMatch.groupValues[1].ifEmpty { flashMatch.groupValues[2] }) == "on"
            setFlashlight(context, on)
            return CommandResult("Turned flashlight ${if (on) "ON" else "OFF"}, $userName.")
        }

        if (Regex("^(?:increase|raise|turn up)\\s+(?:the\\s+)?volume$|^volume\\s+up$").matches(lower)) {
            adjustVolume(context, "up")
            return CommandResult("Increased volume, $userName.")
        }
        if (Regex("^(?:decrease|lower|turn down)\\s+(?:the\\s+)?volume$|^volume\\s+down$").matches(lower)) {
            adjustVolume(context, "down")
            return CommandResult("Lowered volume, $userName.")
        }
        if (Regex("^(?:max|full)\\s+volume$").matches(lower)) {
            adjustVolume(context, "max")
            return CommandResult("Set volume to maximum, $userName.")
        }
        if (Regex("^(?:mute|unmute)(?:\\s+phone|\\s+volume)?$").matches(lower)) {
            val op = if (lower.startsWith("unmute")) "unmute" else "mute"
            adjustVolume(context, op)
            return CommandResult("${if (op == "mute") "Muted" else "Unmuted"} volume, $userName.")
        }

        if (Regex("^(?:silent|vibrate|normal|ring)\\s*(?:mode)?$").matches(lower)) {
            val mode = when {
                lower.startsWith("silent") -> "silent"
                lower.startsWith("vibrate") -> "vibrate"
                else -> "normal"
            }
            val res = setRinger(context, mode)
            return if (res == "permission") {
                CommandResult("Grant Do Not Disturb access for Sigma to switch silent mode.")
            } else {
                CommandResult("Switched phone to $mode mode, $userName.")
            }
        }

        if (Regex("^(?:next|skip)\\s+(?:the\\s+)?(?:song|music|track)$").matches(lower)) {
            sendMediaKey(context, "next")
            return CommandResult("Next track, $userName.")
        }
        if (Regex("^(?:previous|prev|back)\\s+(?:the\\s+)?(?:song|music|track)$").matches(lower)) {
            sendMediaKey(context, "prev")
            return CommandResult("Previous track, $userName.")
        }
        if (Regex("^(?:pause|resume)\\s*(?:the\\s+)?(?:song|music|track|playback)?$").matches(lower)) {
            sendMediaKey(context, "play_pause")
            return CommandResult("Toggled playback, $userName.")
        }

        val alarmMatch = Regex("(?:set|create|add|put)\\s+(?:an?\\s+)?alarm\\s+(?:for|at)?\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|morning|evening|night)?").find(lower)
            ?: Regex("wake\\s+me\\s+up\\s+(?:at|around)?\\s*(\\d{1,2})(?::(\\d{2}))?\\s*(a\\.?m\\.?|p\\.?m\\.?|morning|evening|night)?").find(lower)
        if (alarmMatch != null) {
            var hr = alarmMatch.groupValues[1].toIntOrNull() ?: 7
            val min = alarmMatch.groupValues[2].toIntOrNull() ?: 0
            val mer = alarmMatch.groupValues[3].replace(".", "")
            if ((mer in setOf("pm", "evening", "night")) && hr < 12) hr += 12
            if ((mer in setOf("am", "morning")) && hr == 12) hr = 0
            try {
                val i = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                    putExtra(AlarmClock.EXTRA_HOUR, hr.coerceIn(0, 23))
                    putExtra(AlarmClock.EXTRA_MINUTES, min.coerceIn(0, 59))
                    putExtra(AlarmClock.EXTRA_MESSAGE, "Sigma Alarm")
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(i)
                return CommandResult("Set alarm for $hr:${min.toString().padStart(2, '0')}, $userName.")
            } catch (_: Throwable) {}
        }

        if (Regex("^(?:open\\s+camera|take\\s+(?:a\\s+)?(?:photo|picture|selfie)|camera|record\\s+(?:a\\s+)?video)$").matches(lower)) {
            val video = lower.contains("video")
            try {
                val act = if (video) MediaStore.INTENT_ACTION_VIDEO_CAMERA else MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA
                context.startActivity(Intent(act).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return CommandResult("Opening camera, $userName.")
            } catch (_: Throwable) {}
        }

        if (Regex("^(?:open\\s+)?(wifi|wi-fi|internet|volume|sound)\\s+panel$").matches(lower) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val act = if (lower.contains("volume") || lower.contains("sound")) Settings.Panel.ACTION_VOLUME else Settings.Panel.ACTION_INTERNET_CONNECTIVITY
            try {
                context.startActivity(Intent(act).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return CommandResult("Opened quick panel, $userName.")
            } catch (_: Throwable) {}
        }

        val callMatch = Regex("^(?:call|dial)\\s+(?:to\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (callMatch != null) {
            val who = callMatch.groupValues[1].trim()
            val c = findContact(contacts, who)
            val digits = (c?.phone ?: who).replace(Regex("[^\\d+]"), "")
            if (digits.count { it.isDigit() } >= 7) {
                context.startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$digits")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return CommandResult("Dialing ${c?.name ?: digits}, $userName.")
            }
            return CommandResult("No phone number saved for $who.")
        }

        val waMatch = Regex("^(?:whatsapp|send\\s+(?:a\\s+)?(?:whatsapp|msg|message))\\s+(?:to\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (waMatch != null) {
            val rest = waMatch.groupValues[1].trim()
            val parts = rest.split(Regex("\\s+(?:saying|for|about|that|:)\\s+"), limit = 2)
            val who = parts[0].trim()
            val msg = parts.getOrNull(1)?.trim() ?: ""
            val c = findContact(contacts, who)
            val digits = (c?.phone ?: who).replace(Regex("[^\\d]"), "")
            val url = if (digits.length >= 7) "https://wa.me/$digits${if (msg.isNotEmpty()) "?text=${URLEncoder.encode(msg, "UTF-8")}" else ""}" else "https://wa.me/"
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return CommandResult("Opening WhatsApp${if (c != null) " for ${c.name}" else ""}, $userName.")
        }

        val openMatch = Regex("^(?:open|launch|start)\\s+(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (openMatch != null) {
            val target = openMatch.groupValues[1].trim().replace(Regex("\\s+app$"), "")
            val fallback = when (target.lowercase()) {
                "youtube", "yt" -> "https://www.youtube.com"
                "instagram", "insta" -> "https://www.instagram.com"
                "whatsapp" -> "https://wa.me/"
                "chrome", "google" -> "https://www.google.com"
                "gmail" -> "https://mail.google.com"
                "chatgpt" -> "https://chatgpt.com"
                else -> "https://www.google.com/search?q=${URLEncoder.encode(target, "UTF-8")}"
            }
            if (openInstalledApp(context, target, fallback)) {
                return CommandResult("Opening $target, $userName.")
            }
        }

        val searchMatch = Regex("^(?:search|google)\\s+(?:for\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (searchMatch != null) {
            val q = searchMatch.groupValues[1].trim()
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=${URLEncoder.encode(q, "UTF-8")}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return CommandResult("Searching Google for $q.")
        }

        val ytMatch = Regex("^(?:play|youtube|search youtube for)\\s+(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (ytMatch != null) {
            val q = ytMatch.groupValues[1].trim()
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://www.youtube.com/results?search_query=${URLEncoder.encode(q, "UTF-8")}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return CommandResult("Opening YouTube for $q, $userName.")
        }

        val weatherMatch = Regex("^(?:what(?:'?s| is) the )?weather(?:\\s+(?:in|for)\\s+(.+))?$").find(lower)
        if (weatherMatch != null) {
            return CommandResult(fetchWeather(weatherMatch.groupValues[1].ifBlank { settings.optString("city", "") }))
        }

        // Gemini AI / Cloud Brain fallback
        val aiReply = askGemini(input, settings, contacts, userName)
        if (!aiReply.isNullOrEmpty()) return CommandResult(aiReply)

        return CommandResult("I heard $input, $userName. Add your Gemini API key in Sigma Setup for full AI answers.")
    }
}
