package com.example.sigma

import android.app.Service
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import kotlin.math.abs

class SigmaFloatingOrbService : Service() {

    companion object {
        const val ACTION_SHOW = "com.example.sigma.ACTION_SHOW_ORB"
        const val ACTION_HIDE = "com.example.sigma.ACTION_HIDE_ORB"
        const val ACTION_TOGGLE = "com.example.sigma.ACTION_TOGGLE_ORB"
        @Volatile var isShowing: Boolean = false
    }

    private var windowManager: WindowManager? = null
    private var orbView: View? = null
    private var params: WindowManager.LayoutParams? = null

    override fun onBind(intent: Intent?): IBinder? = null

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
        }
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        showOrb()
        return START_STICKY
    }

    override fun onDestroy() {
        removeOrb()
        super.onDestroy()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun showOrb() {
        if (orbView != null) return
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager

        val sizePx = dp(56)
        val circle = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor("#E60B0B0B"))
            setStroke(dp(2), Color.parseColor("#38D9FF"))
        }

        val label = TextView(this).apply {
            text = "Σ"
            setTextColor(Color.parseColor("#38D9FF"))
            textSize = 22f
            gravity = Gravity.CENTER
            background = circle
            elevation = dp(6).toFloat()
        }

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val lp = WindowManager.LayoutParams(
            sizePx,
            sizePx,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = resources.displayMetrics.widthPixels - sizePx - dp(16)
            y = (resources.displayMetrics.heightPixels * 0.65).toInt()
        }

        var downX = 0f
        var downY = 0f
        var initX = 0
        var initY = 0
        var moved = false

        label.setOnTouchListener { _, ev ->
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.rawX
                    downY = ev.rawY
                    initX = lp.x
                    initY = lp.y
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - downX).toInt()
                    val dy = (ev.rawY - downY).toInt()
                    if (abs(dx) > 10 || abs(dy) > 10) moved = true
                    lp.x = initX + dx
                    lp.y = initY + dy
                    try { windowManager?.updateViewLayout(label, lp) } catch (_: Throwable) {}
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        val wake = Intent(this, MainActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                            putExtra(MainActivity.EXTRA_WAKE, true)
                        }
                        try { startActivity(wake) } catch (_: Throwable) {}
                    }
                    true
                }
                else -> false
            }
        }

        try {
            windowManager?.addView(label, lp)
            orbView = label
            params = lp
            isShowing = true
        } catch (_: Throwable) {
            isShowing = false
        }
    }

    private fun removeOrb() {
        val v = orbView
        orbView = null
        isShowing = false
        if (v != null) {
            try { windowManager?.removeView(v) } catch (_: Throwable) {}
        }
    }
}
