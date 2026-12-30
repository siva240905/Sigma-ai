package com.example.sigma

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

class SigmaAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: SigmaAccessibilityService? = null
        fun isEnabled(): Boolean = instance != null
    }

    data class PilotScreenState(
        val packageName: String,
        val nodesText: String,
        val hasPasswordField: Boolean
    )

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    override fun onInterrupt() {}

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    private fun screenSize(): Pair<Int, Int> {
        val wm = getSystemService(WINDOW_SERVICE) as WindowManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val b = wm.currentWindowMetrics.bounds
            b.width().coerceAtLeast(1) to b.height().coerceAtLeast(1)
        } else {
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            dm.widthPixels.coerceAtLeast(1) to dm.heightPixels.coerceAtLeast(1)
        }
    }

    fun dispatchTap(xNorm: Float, yNorm: Float) {
        val (w, h) = screenSize()
        val px = (xNorm.coerceIn(0f, 1f) * w)
        val py = (yNorm.coerceIn(0f, 1f) * h)
        val path = Path().apply { moveTo(px, py) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 55L)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    fun dispatchSwipe(x1Norm: Float, y1Norm: Float, x2Norm: Float, y2Norm: Float, durationMs: Long = 280L) {
        val (w, h) = screenSize()
        val path = Path().apply {
            moveTo(x1Norm.coerceIn(0f, 1f) * w, y1Norm.coerceIn(0f, 1f) * h)
            lineTo(x2Norm.coerceIn(0f, 1f) * w, y2Norm.coerceIn(0f, 1f) * h)
        }
        val stroke = GestureDescription.StrokeDescription(path, 0L, durationMs.coerceIn(100L, 1200L))
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    fun performBack() {
        performGlobalAction(GLOBAL_ACTION_BACK)
    }

    fun performHome() {
        performGlobalAction(GLOBAL_ACTION_HOME)
    }

    fun performRecents() {
        performGlobalAction(GLOBAL_ACTION_RECENTS)
    }

    fun openNotifications() {
        performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
    }

    fun performScroll(down: Boolean = true, pages: Int = 1) {
        val count = pages.coerceIn(1, 5)
        for (i in 0 until count) {
            if (down) {
                dispatchSwipe(0.5f, 0.78f, 0.5f, 0.25f, 260L)
            } else {
                dispatchSwipe(0.5f, 0.28f, 0.5f, 0.78f, 260L)
            }
            if (i + 1 < count) {
                try { Thread.sleep(320L) } catch (_: Throwable) {}
            }
        }
    }

    fun performHorizontalSwipe(left: Boolean = true) {
        if (left) {
            dispatchSwipe(0.84f, 0.5f, 0.16f, 0.5f, 260L)
        } else {
            dispatchSwipe(0.16f, 0.5f, 0.84f, 0.5f, 260L)
        }
    }

    fun takeScreenshotAction(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            performGlobalAction(GLOBAL_ACTION_TAKE_SCREENSHOT)
        } else false
    }

    fun lockPhoneScreen(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
        } else false
    }

    fun doubleTapNodeOrCenter(query: String = ""): Boolean {
        val rect = findNodeBoundsByText(query)
        val (w, h) = screenSize()
        val xNorm = if (rect != null) rect.centerX().toFloat() / w else 0.5f
        val yNorm = if (rect != null) rect.centerY().toFloat() / h else 0.5f
        dispatchTap(xNorm, yNorm)
        try { Thread.sleep(90L) } catch (_: Throwable) {}
        dispatchTap(xNorm, yNorm)
        return true
    }

    fun longPressNode(query: String): Boolean {
        val root = rootInActiveWindow ?: return false
        val node = findNodeByText(root, query) ?: return false
        if (node.isLongClickable && node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)) return true
        val rect = Rect()
        node.getBoundsInScreen(rect)
        if (!rect.isEmpty) {
            val (w, h) = screenSize()
            val px = rect.centerX().toFloat().coerceIn(0f, w.toFloat())
            val py = rect.centerY().toFloat().coerceIn(0f, h.toFloat())
            val path = Path().apply { moveTo(px, py) }
            val stroke = GestureDescription.StrokeDescription(path, 0L, 650L)
            dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
            return true
        }
        return false
    }

    private fun findNodeByText(root: AccessibilityNodeInfo, query: String): AccessibilityNodeInfo? {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return null
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.add(root)
        var best: AccessibilityNodeInfo? = null
        while (queue.isNotEmpty()) {
            val node = queue.removeFirst()
            val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) node.hintText?.toString() ?: "" else ""
            val label = (node.text?.toString() ?: node.contentDescription?.toString() ?: hint).trim()
            if (label.isNotEmpty() && !node.isPassword) {
                val lower = label.lowercase()
                if (lower == q) return node
                if (best == null && lower.contains(q)) best = node
            }
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        return best
    }

    private fun findNodeBoundsByText(query: String): Rect? {
        if (query.isBlank()) return null
        val root = rootInActiveWindow ?: return null
        val node = findNodeByText(root, query) ?: return null
        val rect = Rect()
        node.getBoundsInScreen(rect)
        return if (rect.isEmpty) null else rect
    }

    fun clickNodeByText(query: String): Boolean {
        val root = rootInActiveWindow ?: return false
        val target = findNodeByText(root, query) ?: return false
        if (target.isClickable && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
        val rect = Rect()
        target.getBoundsInScreen(rect)
        if (!rect.isEmpty) {
            val (w, h) = screenSize()
            dispatchTap(rect.centerX().toFloat() / w, rect.centerY().toFloat() / h)
            return true
        }
        return false
    }

    fun swipeNodeUp(query: String): Boolean {
        val rect = findNodeBoundsByText(query) ?: return false
        val (w, h) = screenSize()
        val xNorm = rect.centerX().toFloat() / w
        val y1 = rect.centerY().toFloat() / h
        val y2 = (y1 - 0.28f).coerceAtLeast(0.15f)
        dispatchSwipe(xNorm, y1, xNorm, y2, 260L)
        return true
    }

    fun isWhatsAppCallConnectedOnScreen(): Boolean {
        val txt = readScreenText()
        if (txt.isEmpty()) return false
        val hasTimer = Regex("\\b0[0-2]:[0-5]\\d\\b").containsMatchIn(txt)
        val hasIncoming = txt.contains("Incoming", ignoreCase = true) || txt.contains("Answer", ignoreCase = true)
        return hasTimer && !hasIncoming
    }

    fun readScreenText(): String {
        val root = rootInActiveWindow ?: return ""
        val lines = mutableListOf<String>()
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.add(root)
        while (queue.isNotEmpty() && lines.size < 35) {
            val node = queue.removeFirst()
            if (!node.isPassword) {
                val txt = (node.text?.toString() ?: node.contentDescription?.toString() ?: "").trim()
                if (txt.isNotEmpty()) {
                    val safe = SigmaPilotEngine.scrubSensitive(txt)
                    if (safe !in lines) lines.add(safe)
                }
            }
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        return lines.joinToString(" | ").take(900)
    }

    fun dumpInteractiveTree(scrubSensitive: Boolean = true): PilotScreenState {
        val root = rootInActiveWindow ?: return PilotScreenState("", "", false)
        val pkg = root.packageName?.toString() ?: ""
        val (w, h) = screenSize()
        val lines = mutableListOf<String>()
        var hasPwd = false
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.add(root)
        while (queue.isNotEmpty() && lines.size < 45) {
            val node = queue.removeFirst()
            if (node.isPassword) hasPwd = true
            val rawLabel = (node.text?.toString() ?: node.contentDescription?.toString() ?: node.hintText?.toString() ?: "").trim()
            val interesting = node.isClickable || node.isEditable || node.isScrollable || rawLabel.isNotEmpty()
            if (interesting && !node.isPassword) {
                val rect = Rect()
                node.getBoundsInScreen(rect)
                if (rect.width() > 6 && rect.height() > 6) {
                    val nx = ((rect.centerX().toFloat() / w) * 1000).toInt().coerceIn(0, 1000)
                    val ny = ((rect.centerY().toFloat() / h) * 1000).toInt().coerceIn(0, 1000)
                    val clean = if (scrubSensitive) SigmaPilotEngine.scrubSensitive(rawLabel) else rawLabel
                    val tag = buildString {
                        if (node.isEditable) append("INPUT")
                        else if (node.isClickable) append("BTN")
                        else append("TXT")
                    }
                    if (clean.isNotEmpty() || node.isEditable) {
                        lines.add("[$tag ($nx,$ny)] ${clean.take(70)}")
                    }
                }
            }
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        return PilotScreenState(pkg, lines.joinToString("\n"), hasPwd)
    }

    fun typeText(text: String, replaceAll: Boolean = false): Boolean {
        val root = rootInActiveWindow ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableNode(root) ?: return false
        if (focused.isPassword) return false
        val existing = focused.text?.toString() ?: ""
        val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) focused.hintText?.toString() ?: "" else ""
        val base = if (replaceAll || existing == hint) "" else if (existing.isEmpty()) "" else "$existing "
        val next = if (replaceAll) text else (if (existing == hint || existing.isEmpty()) text else "$existing $text")
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
        }
        focused.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        return focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    fun typeTextInField(fieldQuery: String, text: String, replaceAll: Boolean = false): Boolean {
        val root = rootInActiveWindow ?: return false
        val target = findNodeByText(root, fieldQuery) ?: return false
        if (target.isPassword) return false
        val rect = Rect()
        target.getBoundsInScreen(rect)
        if (!rect.isEmpty) {
            val (w, h) = screenSize()
            dispatchTap(rect.centerX().toFloat() / w, rect.centerY().toFloat() / h)
            try { Thread.sleep(240L) } catch (_: Throwable) {}
        }
        val freshRoot = rootInActiveWindow ?: root
        val editable = if (target.isEditable) target else (freshRoot.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableNode(freshRoot)) ?: return false
        if (editable.isPassword) return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        editable.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        return editable.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    fun clearFocusedText(): Boolean {
        val root = rootInActiveWindow ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableNode(root) ?: return false
        if (focused.isPassword) return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "")
        }
        return focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    fun pressEnterOrSubmit(): Boolean {
        val root = rootInActiveWindow ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableNode(root)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && focused != null) {
            if (focused.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
                return true
            }
        }
        for (btn in listOf("send", "search", "submit", "go", "done", "post")) {
            if (clickNodeByText(btn)) return true
        }
        return false
    }

    fun backspaceText() {
        val root = rootInActiveWindow ?: return
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableNode(root) ?: return
        val existing = focused.text?.toString() ?: ""
        if (existing.isEmpty()) return
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, existing.dropLast(1))
        }
        focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun findEditableNode(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isEditable && node.isFocusable) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val hit = findEditableNode(child)
            if (hit != null) return hit
        }
        return null
    }
}
