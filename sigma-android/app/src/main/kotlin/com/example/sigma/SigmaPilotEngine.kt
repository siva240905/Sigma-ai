package com.example.sigma

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

/**
 * OpenUltron Android Pilot: Accessibility-tree screen automation with strict financial/password/OTP safety rules.
 */
object SigmaPilotEngine {

    private val BLOCKED_PACKAGE_HINTS = listOf(
        "paisa", "phonepe", "paytm", "upi", "freecharge", "mobikwik", "bhim",
        "paypal", "wallet", "bank", "yono", "imobile", "hdfc", "icici", "axis",
        "sbi", "kotak", "keepass", "bitwarden", "1password", "lastpass", "dashlane",
        "authenticator", "authy", "cred", "groww", "zerodha"
    )

    private val RISKY_ACTION_REGEX = Regex(
        "\\b(send|post|pay|buy|checkout|purchase|transfer|delete|uninstall|remove|publish|confirm\\s+order|place\\s+order)\\b",
        RegexOption.IGNORE_CASE
    )

    @Volatile var stopRequested: Boolean = false
    @Volatile var isRunning: Boolean = false
    @Volatile private var pendingConfirmGoal: String? = null
    @Volatile private var pendingConfirmReason: String? = null
    @Volatile private var pendingActionJson: JSONObject? = null

    fun isBlockedPackage(pkg: String): Boolean {
        val lower = pkg.lowercase()
        return BLOCKED_PACKAGE_HINTS.any { lower.contains(it) }
    }

    fun scrubSensitive(text: String): String {
        var out = text
        out = out.replace(Regex("\\bAIza[0-9A-Za-z\\-_]{25,}\\b"), "[REDACTED_KEY]")
        out = out.replace(Regex("\\bsk-[0-9A-Za-z\\-_]{20,}\\b"), "[REDACTED_KEY]")
        out = out.replace(Regex("\\bnvapi-[0-9A-Za-z\\-_]{20,}\\b"), "[REDACTED_KEY]")
        out = out.replace(Regex("\\b(?:\\d[ -]?){13,19}\\b"), "[REDACTED_CARD]")
        out = out.replace(
            Regex("\\b(otp|code|pin|cvv|passcode)\\s*(?:is|:|=)?\\s*(\\d{4,8})\\b", RegexOption.IGNORE_CASE),
            "$1 [REDACTED_OTP]"
        )
        return out
    }

    fun hasPendingConfirmation(): Boolean = pendingActionJson != null

    fun cancelPendingConfirmation(): String {
        pendingConfirmGoal = null
        pendingConfirmReason = null
        pendingActionJson = null
        return "Cancelled the Pilot action."
    }

    fun confirmAndContinue(context: Context): String {
        val act = pendingActionJson ?: return "No pending Pilot action."
        val goal = pendingConfirmGoal ?: ""
        pendingActionJson = null
        pendingConfirmReason = null
        pendingConfirmGoal = null
        val a11y = SigmaAccessibilityService.instance
            ?: return "Enable 'Sigma Remote Control' in Android Accessibility settings first."
        executeAction(a11y, act)
        return if (goal.isNotBlank()) "Confirmed and executed: $goal" else "Confirmed Pilot tap."
    }

    fun requestStop(): String {
        stopRequested = true
        isRunning = false
        pendingActionJson = null
        pendingConfirmGoal = null
        pendingConfirmReason = null
        return "Stopped Android Pilot."
    }

    fun runGoal(context: Context, goal: String): String {
        val a11y = SigmaAccessibilityService.instance
        if (a11y == null) {
            try {
                context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Throwable) {}
            return "Enable 'Sigma Remote Control' in Accessibility settings first so Pilot can tap and scroll for you."
        }

        val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        if (km?.isKeyguardLocked == true) {
            return "Unlock your phone screen before running Pilot."
        }

        val cfg = SigmaHeadlessEngine.loadConfig(context)
        val settings = cfg.optJSONObject("settings") ?: JSONObject()
        val apiKey = settings.optString("geminiApiKey", "").trim()
        if (apiKey.isEmpty()) {
            return "Add your Gemini API key in Sigma Setup to run multi-step Android Pilot."
        }

        stopRequested = false
        isRunning = true
        val actionsDone = mutableListOf<String>()

        try {
            val startedAt = System.currentTimeMillis()
            for (step in 1..6) {
                if (stopRequested) break
                if (System.currentTimeMillis() - startedAt > 5 * 60 * 1000L) break
                if (km?.isKeyguardLocked == true) {
                    actionsDone.add("Stopped because screen locked")
                    break
                }

                val tree = a11y.dumpInteractiveTree(scrubSensitive = true)
                if (isBlockedPackage(tree.packageName)) {
                    return "Pilot blocked for safety inside sensitive app (${tree.packageName})."
                }

                val nextJson = askPilotStep(apiKey, settings, goal, tree.packageName, tree.nodesText, actionsDone)
                    ?: return if (actionsDone.isNotEmpty()) {
                        "Pilot steps completed: ${actionsDone.joinToString(" -> ")}"
                    } else {
                        "Pilot could not plan the next tap on ${tree.packageName}."
                    }

                val actType = nextJson.optString("action", "done").lowercase()
                val reason = nextJson.optString("reason", actType)

                if (actType == "done") {
                    if (actionsDone.isEmpty() && reason.isNotBlank()) return reason
                    return "Pilot finished: ${actionsDone.joinToString(" -> ")}"
                }

                if (actType == "confirm" || (actType in setOf("tap", "type") && RISKY_ACTION_REGEX.containsMatchIn("$reason ${nextJson.optString("text", "")}"))) {
                    pendingActionJson = nextJson.put("action", if (actType == "confirm") "tap" else actType)
                    pendingConfirmGoal = goal
                    pendingConfirmReason = reason
                    return "Pilot safety check: Confirm \"$reason\"? Say yes or cancel."
                }

                if (actType == "type" && tree.hasPasswordField) {
                    return "Pilot refused to type because a password field is active on screen."
                }

                executeAction(a11y, nextJson)
                actionsDone.add(reason.take(40))
                try { Thread.sleep(900L) } catch (_: Throwable) {}
            }
            return if (actionsDone.isEmpty()) "Pilot made no screen changes." else "Pilot ran: ${actionsDone.joinToString(" -> ")}"
        } finally {
            isRunning = false
        }
    }

    private fun executeAction(a11y: SigmaAccessibilityService, act: JSONObject) {
        when (act.optString("action", "").lowercase()) {
            "tap" -> {
                val x = (act.optDouble("x", 500.0) / 1000.0).toFloat()
                val y = (act.optDouble("y", 500.0) / 1000.0).toFloat()
                a11y.dispatchTap(x, y)
            }
            "type" -> {
                if (act.has("x") && act.has("y")) {
                    a11y.dispatchTap(
                        (act.optDouble("x", 500.0) / 1000.0).toFloat(),
                        (act.optDouble("y", 500.0) / 1000.0).toFloat()
                    )
                    try { Thread.sleep(220L) } catch (_: Throwable) {}
                }
                val txt = act.optString("text", "")
                if (txt.isNotEmpty()) a11y.typeText(txt)
            }
            "scroll_down" -> a11y.performScroll(down = true)
            "scroll_up" -> a11y.performScroll(down = false)
            "back" -> a11y.performBack()
            "home" -> a11y.performHome()
        }
    }

    private fun askPilotStep(
        apiKey: String,
        settings: JSONObject,
        goal: String,
        packageName: String,
        nodesText: String,
        history: List<String>
    ): JSONObject? {
        val prompt = buildString {
            append("Goal: \"$goal\"\n")
            append("Foreground App: $packageName\n")
            if (history.isNotEmpty()) append("Steps already done: ${history.joinToString(" -> ")}\n")
            append("Visible interactive UI elements (coordinates 0..1000):\n$nodesText\n\n")
            append("Return ONLY JSON for the single next action: ")
            append("{\"action\":\"tap|type|scroll_down|scroll_up|back|home|confirm|done\",\"x\":number,\"y\":number,\"text\":string,\"reason\":string}. ")
            append("Use \"confirm\" before posting, sending messages, buying, deleting, or installing.")
        }

        val payload = JSONObject().apply {
            put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", prompt)))))
            put("generationConfig", JSONObject().apply {
                put("temperature", 0.2)
                put("responseMimeType", "application/json")
            })
        }.toString()

        val model = settings.optString("geminiModel", "gemini-3.1-flash-lite").ifBlank { "gemini-3.1-flash-lite" }
        val url = "https://generativelanguage.googleapis.com/v1beta/models/${URLEncoder.encode(model, "UTF-8")}:generateContent?key=${URLEncoder.encode(apiKey, "UTF-8")}"
        val (code, resp) = SigmaHeadlessEngine.httpPostJson(url, payload, timeoutMs = 10000)
        if (code !in 200..299) return null
        return try {
            val raw = JSONObject(resp).optJSONArray("candidates")?.optJSONObject(0)
                ?.optJSONObject("content")?.optJSONArray("parts")?.optJSONObject(0)
                ?.optString("text", "")?.trim() ?: return null
            JSONObject(raw)
        } catch (_: Throwable) {
            null
        }
    }
}
