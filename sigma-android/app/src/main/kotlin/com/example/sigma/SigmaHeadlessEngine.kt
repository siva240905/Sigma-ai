package com.example.sigma

import android.app.ActivityManager
import android.content.ClipboardManager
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
    const val KEY_PHONE_MEMORIES = "sigma_phone_memories"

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

    internal fun loadConfig(context: Context): JSONObject {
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

    internal fun httpPostJson(urlStr: String, body: String, headers: Map<String, String> = emptyMap(), timeoutMs: Int = 9000): Pair<Int, String> {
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

    private fun loadPhoneMemories(context: Context): MutableList<String> {
        val raw = context.getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
            .getString(KEY_PHONE_MEMORIES, "[]") ?: "[]"
        val out = mutableListOf<String>()
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val item = arr.optString(i, "").trim()
                if (item.isNotEmpty()) out.add(item)
            }
        } catch (_: Throwable) {}
        return out
    }

    private fun savePhoneMemories(context: Context, items: List<String>) {
        val arr = JSONArray()
        items.take(40).forEach { arr.put(it) }
        context.getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY_PHONE_MEMORIES, arr.toString()).apply()
    }

    private fun containsBlockedSecret(text: String): Boolean {
        if (Regex("\\b(password|passcode|otp|cvv|pin\\s+is|atm\\s+pin)\\b", RegexOption.IGNORE_CASE).containsMatchIn(text)) return true
        return Regex("\\b(?:\\d[ -]?){13,19}\\b").containsMatchIn(text)
    }

    private fun fetchGoogleNews(topic: String): String {
        val q = topic.trim().ifBlank { "India technology" }
        val url = "https://news.google.com/rss/search?q=${URLEncoder.encode(q, "UTF-8")}&hl=en-IN&gl=IN&ceid=IN:en"
        val xml = httpGetJson(url, 6000) ?: return "Could not fetch live news right now."
        val titles = Regex("<title><!\\[CDATA\\[(.+?)]]></title>|<title>([^<]+)</title>")
            .findAll(xml)
            .map { (it.groupValues[1].ifBlank { it.groupValues[2] }).trim() }
            .filter { it.isNotEmpty() && !it.startsWith("Google News", ignoreCase = true) && !it.contains(" - Google News") }
            .distinct()
            .take(4)
            .toList()
        return if (titles.isNotEmpty()) {
            "Top news${if (topic.isNotBlank()) " on $topic" else ""}: ${titles.joinToString(" | ")}"
        } else {
            "No recent headlines found for $q."
        }
    }

    private fun fetchWikipediaSummary(topic: String): String? {
        val slug = URLEncoder.encode(topic.trim().replace(Regex("\\s+"), "_"), "UTF-8")
        val raw = httpGetJson("https://en.wikipedia.org/api/rest_v1/page/summary/$slug", 5000) ?: return null
        return try {
            val extract = JSONObject(raw).optString("extract", "").trim()
            if (extract.isEmpty()) null else extract.split(Regex("(?<=[.!?])\\s+")).take(2).joinToString(" ")
        } catch (_: Throwable) {
            null
        }
    }

    private fun askGemini(context: Context, input: String, settings: JSONObject, contacts: List<SyncedContact>, userName: String): String? {
        val safeInput = SigmaPilotEngine.scrubSensitive(input)
        val phoneMemories = loadPhoneMemories(context)
        val sysText = buildString {
            append("You are Sigma, a concise J.A.R.V.I.S.-style voice assistant floating over the user's Android phone. ")
            append("User name: $userName. Current time: ${Date()}. ")
            val profile = settings.optString("profileText", "").trim()
            if (profile.isNotEmpty()) append("Profile: ${profile.take(400)}. ")
            if (phoneMemories.isNotEmpty()) {
                append("On-phone saved memories: ${phoneMemories.take(12).joinToString("; ")}. ")
            }
            if (contacts.isNotEmpty()) {
                append("Contacts sample: ${contacts.take(10).joinToString("; ") { "${it.name}[${it.phone}]" }}. ")
            }
            append("Keep voice answers crisp (1-3 sentences) and plain spoken text.")
        }

        val apiKey = settings.optString("geminiApiKey", "").trim()
        if (apiKey.isNotEmpty()) {
            val preferred = settings.optString("geminiModel", "gemini-3.1-flash-lite").ifBlank { "gemini-3.1-flash-lite" }
            val models = listOf(preferred, "gemini-3-flash-preview", "gemini-flash-lite-latest").distinct()

            val contents = JSONArray()
            for ((u, a) in memoryTurns.takeLast(6)) {
                contents.put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", u))))
                contents.put(JSONObject().put("role", "model").put("parts", JSONArray().put(JSONObject().put("text", a))))
            }
            contents.put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", safeInput))))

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
                        memoryTurns.add(safeInput to reply)
                        if (memoryTurns.size > 10) memoryTurns.removeAt(0)
                        return reply
                    }
                }
                if (code !in setOf(404, 429, 500, 502, 503, 504)) break
            }
        }

        // OpenUltron-style OpenRouter / NVIDIA free-key fallback
        val orKey = settings.optString("openrouterApiKey", "").trim()
        val nvKey = settings.optString("nvidiaApiKey", "").trim()
        val providers = listOfNotNull(
            if (orKey.isNotEmpty()) Triple("https://openrouter.ai/api/v1/chat/completions", orKey, "google/gemini-2.0-flash-exp:free") else null,
            if (nvKey.isNotEmpty()) Triple("https://integrate.api.nvidia.com/v1/chat/completions", nvKey, "meta/llama-3.1-8b-instruct") else null
        )
        for ((endpoint, key, modelId) in providers) {
            val msgs = JSONArray().put(JSONObject().put("role", "system").put("content", sysText))
            for ((u, a) in memoryTurns.takeLast(4)) {
                msgs.put(JSONObject().put("role", "user").put("content", u))
                msgs.put(JSONObject().put("role", "assistant").put("content", a))
            }
            msgs.put(JSONObject().put("role", "user").put("content", safeInput))
            val body = JSONObject().put("model", modelId).put("messages", msgs).put("temperature", 0.6).toString()
            val (code, resp) = httpPostJson(endpoint, body, mapOf("Authorization" to "Bearer $key"), 9000)
            if (code in 200..299) {
                val reply = try {
                    JSONObject(resp).optJSONArray("choices")?.optJSONObject(0)
                        ?.optJSONObject("message")?.optString("content", "")?.trim()
                } catch (_: Throwable) { null }
                if (!reply.isNullOrEmpty()) {
                    memoryTurns.add(safeInput to reply)
                    if (memoryTurns.size > 10) memoryTurns.removeAt(0)
                    return reply
                }
            }
        }
        return null
    }

    fun execute(context: Context, rawInput: String): CommandResult {
        val trimmed = rawInput.trim()
        val cfg = loadConfig(context)
        val settings = cfg.optJSONObject("settings") ?: JSONObject()
        val userName = settings.optString("userName", "Sivakumar").ifBlank { "Sivakumar" }

        val input = trimmed.replace(Regex("^(?:hey\\s+|ok\\s+|hi\\s+)?sigma[,:\\s]+", RegexOption.IGNORE_CASE), "").trim()
        val lower = input.lowercase().replace(Regex("[.!?]+$"), "").trim()

        // Explicit stop-listening commands end continuous listening without killing Sigma.
        val isStopListening = Regex("^(?:stop|stop\\s+listening|pause\\s+listening|stop\\s+talking|sleep|go\\s+to\\s+sleep|close\\s+mic|mic\\s+off|that'?s\\s+all|done\\s+listening|mute\\s+mic|no\\s+more)$").matches(lower)
        if (isStopListening) {
            if (SigmaPilotEngine.hasPendingConfirmation()) {
                SigmaPilotEngine.cancelPendingConfirmation()
            }
            return CommandResult("Stopped listening, $userName. Tap the Orb whenever you need me.", keepListening = false)
        }

        val explicitlyStoppedPilot = Regex("^(?:stop|cancel|abort|hide|exit)\\s+pilot$|^pilot\\s+off$").matches(lower)
        val res = executeInternal(context, rawInput)
        return if (explicitlyStoppedPilot) res.copy(keepListening = false) else res.copy(keepListening = true)
    }

    private fun executeInternal(context: Context, rawInput: String): CommandResult {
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

        // Pending Pilot confirmation ("yes" / "cancel")
        if (SigmaPilotEngine.hasPendingConfirmation()) {
            if (Regex("^(?:yes|y|yeah|ok|okay|confirm|do it|proceed)$").matches(lower)) {
                return CommandResult(SigmaPilotEngine.confirmAndContinue(context))
            }
            if (Regex("^(?:no|n|cancel|stop|abort|deny)$").matches(lower)) {
                return CommandResult(SigmaPilotEngine.cancelPendingConfirmation())
            }
        }

        if (Regex("^(?:stop|cancel|abort|hide|exit)\\s+pilot$|^pilot\\s+off$").matches(lower)) {
            try {
                context.startService(
                    Intent(context, SigmaFloatingOrbService::class.java).apply {
                        action = SigmaFloatingOrbService.ACTION_HIDE_PILOT_BAR
                    }
                )
            } catch (_: Throwable) {}
            return CommandResult(SigmaPilotEngine.requestStop())
        }

        if (Regex("^(?:pilot(?:\\s+mode)?|start\\s+pilot|pilot\\s+on)$").matches(lower)) {
            if (!SigmaAccessibilityService.isEnabled()) {
                return CommandResult(SigmaPilotEngine.runGoal(context, "check status"))
            }
            try {
                context.startService(
                    Intent(context, SigmaFloatingOrbService::class.java).apply {
                        action = SigmaFloatingOrbService.ACTION_SHOW_PILOT_BAR
                    }
                )
            } catch (_: Throwable) {}
            return CommandResult(
                "Pilot Mode active, $userName. Floating controls opened (Scroll, Back, Enter, TYPE voice, STOP). Try \"type hello\", \"scroll down\", \"swipe right\", \"tap Send\", \"read screen\", or \"take screenshot\".",
                keepListening = true
            )
        }

        // OpenUltron Android Pilot multi-step UI automation
        val pilotMatch = Regex("^(?:pilot(?:\\s+mode)?[:\\s]+)(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (pilotMatch != null) {
            return CommandResult(SigmaPilotEngine.runGoal(context, pilotMatch.groupValues[1].trim()))
        }

        // Multi-step Pilot command chaining (e.g. "scroll down and tap like", "type hello and press enter")
        val chainSteps = input.split(
            Regex("\\s+and\\s+(?=(?:scroll|swipe|tap|click|double\\s+tap|long\\s+press|type|write|enter|clear|backspace|paste|press|hit|submit|go|open|read|take|copy)\\b)", RegexOption.IGNORE_CASE)
        ).map { it.trim() }.filter { it.isNotEmpty() }
        if (chainSteps.size in 2..4) {
            val replies = mutableListOf<String>()
            for ((idx, step) in chainSteps.withIndex()) {
                val res = execute(context, step)
                replies.add(res.reply)
                if (idx + 1 < chainSteps.size) {
                    try { Thread.sleep(650L) } catch (_: Throwable) {}
                }
            }
            return CommandResult(replies.joinToString(" -> "))
        }

        // Direct Android Accessibility Typing & Clipboard
        val typeInFieldMatch = Regex("^(?:type|write|enter)\\s+[\"']?(.+?)[\"']?\\s+(?:in|into|on)\\s+(?:the\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (typeInFieldMatch != null) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to type on screen.")
            val textToType = typeInFieldMatch.groupValues[1].trim()
            val fieldName = typeInFieldMatch.groupValues[2].trim()
            val ok = a11y.typeTextInField(fieldName, textToType)
            return CommandResult(if (ok) "Typed \"$textToType\" in $fieldName, $userName." else "Could not locate input \"$fieldName\" on screen.")
        }

        val replaceTypeMatch = Regex("^replace\\s+(?:text|it|input)\\s+(?:with|to)\\s+[\"']?(.+?)[\"']?$", RegexOption.IGNORE_CASE).find(input)
        if (replaceTypeMatch != null) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to edit text.")
            val ok = a11y.typeText(replaceTypeMatch.groupValues[1].trim(), replaceAll = true)
            return CommandResult(if (ok) "Replaced text cleanly, $userName." else "Tap an editable box first.")
        }

        val directTypeMatch = Regex("^(?:type|write|dictate)\\s+[\"']?(.+?)[\"']?$", RegexOption.IGNORE_CASE).find(input)
        if (directTypeMatch != null) {
            val txt = directTypeMatch.groupValues[1].trim()
            if (txt.isNotEmpty() && !Regex("^(?:an?\\s+(?:email|mail|essay|letter|code|note)|for\\s+me)$", RegexOption.IGNORE_CASE).matches(txt)) {
                val a11y = SigmaAccessibilityService.instance
                    ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to type on screen.")
                val ok = a11y.typeText(txt)
                return CommandResult(if (ok) "Typed \"$txt\", $userName." else "Tap an editable text field on screen first.")
            }
        }

        if (Regex("^(?:clear\\s+(?:text|input|box|field)|erase\\s+text)$").matches(lower)) {
            val ok = SigmaAccessibilityService.instance?.clearFocusedText()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult(if (ok) "Cleared input field, $userName." else "No active input field to clear.")
        }

        if (Regex("^(?:backspace|delete\\s+(?:last\\s+)?(?:char|character|letter))$").matches(lower)) {
            SigmaAccessibilityService.instance?.backspaceText()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Deleted last character.")
        }

        if (Regex("^(?:paste(?:\\s+text|\\s+clipboard)?)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            val cb = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            val clip = cb?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
            if (clip.isEmpty()) return CommandResult("Clipboard is empty, $userName.")
            val ok = a11y.typeText(clip)
            return CommandResult(if (ok) "Pasted clipboard text, $userName." else "Tap an editable field first to paste.")
        }

        if (Regex("^(?:press\\s+enter|hit\\s+enter|press\\s+search|press\\s+send|submit\\s+(?:input|message|form)?)$").matches(lower)) {
            val ok = SigmaAccessibilityService.instance?.pressEnterOrSubmit()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult(if (ok) "Submitted, $userName." else "Could not find an Enter/Send button on screen.")
        }

        // Direct Android Accessibility navigation / scroll / swipe / screenshot / screen reader
        if (Regex("^(?:scroll\\s+to\\s+bottom|scroll\\s+bottom|go\\s+to\\s+bottom)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings for touchless scrolling.")
            a11y.performScroll(down = true, pages = 4)
            return CommandResult("Scrolled to bottom, $userName.")
        }
        if (Regex("^(?:scroll\\s+to\\s+top|scroll\\s+top|go\\s+to\\s+top)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings for touchless scrolling.")
            a11y.performScroll(down = false, pages = 4)
            return CommandResult("Scrolled to top, $userName.")
        }
        if (Regex("^(?:scroll\\s+(?:down|more)|page\\s+down|keep\\s+scrolling)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings for touchless scrolling.")
            a11y.performScroll(down = true, pages = if (lower.contains("more") || lower.contains("keep")) 2 else 1)
            return CommandResult("Scrolled down, $userName.")
        }
        if (Regex("^(?:scroll\\s+up|page\\s+up)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings for touchless scrolling.")
            a11y.performScroll(down = false, pages = 1)
            return CommandResult("Scrolled up, $userName.")
        }
        if (Regex("^(?:swipe\\s+left|next\\s+(?:photo|slide|page|card))$").matches(lower)) {
            SigmaAccessibilityService.instance?.performHorizontalSwipe(left = true)
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Swiped left, $userName.")
        }
        if (Regex("^(?:swipe\\s+right|prev(?:ious)?\\s+(?:photo|slide|page|card))$").matches(lower)) {
            SigmaAccessibilityService.instance?.performHorizontalSwipe(left = false)
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Swiped right, $userName.")
        }
        if (Regex("^(?:next\\s+(?:reel|short|video))$").matches(lower)) {
            SigmaAccessibilityService.instance?.performScroll(down = true, pages = 1)
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Swiped to next item.")
        }
        if (Regex("^(?:read\\s+screen|what'?s\\s+on\\s+(?:my\\s+)?screen|screen\\s+text)$").matches(lower)) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            val txt = a11y.readScreenText()
            return CommandResult(if (txt.isNotEmpty()) "On screen: $txt" else "No readable text found on current screen.")
        }
        if (Regex("^(?:take\\s+(?:a\\s+)?screenshot|screenshot)$").matches(lower)) {
            val ok = SigmaAccessibilityService.instance?.takeScreenshotAction()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to take screenshots.")
            return CommandResult(if (ok) "Captured phone screenshot, $userName." else "Screenshot requires Android 9+.")
        }
        if (Regex("^(?:lock\\s+(?:my\\s+)?(?:phone|screen))$").matches(lower)) {
            val ok = SigmaAccessibilityService.instance?.lockPhoneScreen()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to lock screen.")
            return CommandResult(if (ok) "Locking phone screen." else "Screen lock requires Android 9+.")
        }
        if (Regex("^(?:recent\\s+apps|open\\s+recents|recents)$").matches(lower)) {
            SigmaAccessibilityService.instance?.performRecents()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Opened recent apps.")
        }
        val dblTapMatch = Regex("^double\\s+tap\\s+(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (dblTapMatch != null) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            a11y.doubleTapNodeOrCenter(dblTapMatch.groupValues[1].trim())
            return CommandResult("Double-tapped ${dblTapMatch.groupValues[1].trim()}, $userName.")
        }
        val longPressMatch = Regex("^long\\s+press\\s+(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (longPressMatch != null) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            val ok = a11y.longPressNode(longPressMatch.groupValues[1].trim())
            return CommandResult(if (ok) "Long-pressed ${longPressMatch.groupValues[1].trim()}, $userName." else "Could not locate ${longPressMatch.groupValues[1].trim()} on screen.")
        }
        if (Regex("^(?:go\\s+back|navigate\\s+back)$").matches(lower)) {
            SigmaAccessibilityService.instance?.performBack()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Went back, $userName.")
        }
        if (Regex("^(?:go\\s+home|home\\s+screen)$").matches(lower)) {
            SigmaAccessibilityService.instance?.performHome()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Opened Home screen, $userName.")
        }
        if (Regex("^(?:open|show)\\s+notifications$").matches(lower)) {
            SigmaAccessibilityService.instance?.openNotifications()
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings first.")
            return CommandResult("Opened notifications.")
        }
        val tapMatch = Regex("^(?:tap|click|press)\\s+(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (tapMatch != null) {
            val a11y = SigmaAccessibilityService.instance
                ?: return CommandResult("Enable 'Sigma Remote Control' in Accessibility settings to tap buttons.")
            val target = tapMatch.groupValues[1].trim()
            val ok = a11y.clickNodeByText(target)
            return CommandResult(if (ok) "Tapped \"$target\", $userName." else "Could not find \"$target\" on screen.")
        }

        // OpenUltron Orb color theme on Android
        val themeMatch = Regex("^(?:orb\\s+(?:theme|color|colour)|set\\s+orb\\s+(?:theme|color))\\s+(cyan|crimson|red|emerald|green|amber|gold|violet|purple|frost|silver|ultron)$").find(lower)
        if (themeMatch != null) {
            val theme = themeMatch.groupValues[1]
            try {
                context.startService(
                    Intent(context, SigmaFloatingOrbService::class.java).apply {
                        action = SigmaFloatingOrbService.ACTION_SET_THEME
                        putExtra(SigmaFloatingOrbService.EXTRA_THEME, theme)
                    }
                )
            } catch (_: Throwable) {}
            return CommandResult("Switched phone Orb theme to $theme, $userName.")
        }

        // On-Phone Personal Memory ("remember that I park on level 3" / "what do you remember" / "forget ...")
        val remMemMatch = Regex("^remember\\s+(?:that\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (remMemMatch != null) {
            val fact = remMemMatch.groupValues[1].trim()
            if (containsBlockedSecret(fact)) {
                return CommandResult("For your privacy, Sigma never stores passwords, OTPs, PINs, or card numbers.")
            }
            val list = loadPhoneMemories(context)
            list.removeAll { it.equals(fact, ignoreCase = true) }
            list.add(0, fact)
            savePhoneMemories(context, list)
            return CommandResult("Remembered on phone: \"$fact\", $userName.")
        }
        if (Regex("^(?:what\\s+do\\s+you\\s+remember|list\\s+(?:phone\\s+)?memor(?:y|ies)|my\\s+memories)$").matches(lower)) {
            val list = loadPhoneMemories(context)
            return CommandResult(
                if (list.isEmpty()) "No saved phone memories yet, $userName. Say \"remember that I park on level 3\"."
                else "Saved memories (${list.size}): ${list.take(8).joinToString(" | ")}"
            )
        }
        val forgetMatch = Regex("^forget\\s+(?:where\\s+|about\\s+|that\\s+)?(.+)$", RegexOption.IGNORE_CASE).find(input)
        if (forgetMatch != null) {
            val q = forgetMatch.groupValues[1].trim().lowercase()
            val list = loadPhoneMemories(context)
            val before = list.size
            list.removeAll { it.lowercase().contains(q) }
            savePhoneMemories(context, list)
            val removed = before - list.size
            return CommandResult(if (removed > 0) "Forgot $removed matching memory item(s), $userName." else "No saved memory matched \"$q\".")
        }
        if (Regex("^clear\\s+(?:phone\\s+)?memor(?:y|ies)$").matches(lower)) {
            savePhoneMemories(context, emptyList())
            return CommandResult("Cleared on-phone memories, $userName.")
        }

        // OpenUltron Timer & Quick Countdown Reminder (no AI key needed)
        val timerMatch = Regex("(?:set\\s+(?:a\\s+)?timer|remind\\s+me\\s+in)\\s+(?:for\\s+)?(\\d+)\\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?:\\s+(?:for|to|named)\\s+(.+))?$").find(lower)
        if (timerMatch != null) {
            val qty = timerMatch.groupValues[1].toIntOrNull()?.coerceAtLeast(1) ?: 1
            val unit = timerMatch.groupValues[2]
            val mult = when {
                unit.startsWith("h") -> 3600
                unit.startsWith("m") -> 60
                else -> 1
            }
            val secs = (qty * mult).coerceIn(1, 86400)
            val label = timerMatch.groupValues[3].ifBlank { "Sigma Timer" }
            try {
                val i = Intent(AlarmClock.ACTION_SET_TIMER).apply {
                    putExtra(AlarmClock.EXTRA_LENGTH, secs)
                    putExtra(AlarmClock.EXTRA_MESSAGE, label)
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(i)
                return CommandResult("Started $qty$unit timer ($label), $userName.")
            } catch (_: Throwable) {}
        }

        // System Settings quick shortcuts
        val settingsMatch = Regex("^open\\s+(wifi|wi-fi|bluetooth|display|sound|accessibility|dnd|battery)\\s+settings$").find(lower)
        if (settingsMatch != null) {
            val act = when (settingsMatch.groupValues[1]) {
                "wifi", "wi-fi" -> Settings.ACTION_WIFI_SETTINGS
                "bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
                "display" -> Settings.ACTION_DISPLAY_SETTINGS
                "sound" -> Settings.ACTION_SOUND_SETTINGS
                "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS
                "dnd" -> Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS
                "battery" -> Intent.ACTION_POWER_USAGE_SUMMARY
                else -> Settings.ACTION_SETTINGS
            }
            try {
                context.startActivity(Intent(act).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return CommandResult("Opened ${settingsMatch.groupValues[1]} settings, $userName.")
            } catch (_: Throwable) {}
        }

        // Standalone Google News & Wikipedia (no PC / no AI key required)
        val newsMatch = Regex("^(?:what(?:'?s| is)\\s+(?:in\\s+)?(?:the\\s+)?news|news(?:\\s+(?:about|on|for)\\s+(.+))?)$").find(lower)
        if (newsMatch != null) {
            return CommandResult(fetchGoogleNews(newsMatch.groupValues[1]))
        }
        val wikiMatch = Regex("^(?:wikipedia|wiki)\\s+(.+)$").find(lower)
        if (wikiMatch != null) {
            val summary = fetchWikipediaSummary(wikiMatch.groupValues[1])
            return CommandResult(summary ?: "No Wikipedia summary found for ${wikiMatch.groupValues[1]}.")
        }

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

        // Gemini AI / OpenRouter / NVIDIA fallback
        val aiReply = askGemini(context, input, settings, contacts, userName)
        if (!aiReply.isNullOrEmpty()) return CommandResult(aiReply)

        return CommandResult("I heard $input, $userName. Add your Gemini API key in Sigma Setup for full AI answers.")
    }
}
