package com.example.sigma

import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RadialGradient
import android.graphics.Shader
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

class SigmaFloatingOrbService : Service() {

    companion object {
        const val ACTION_SHOW = "com.example.sigma.ACTION_SHOW_ORB"
        const val ACTION_HIDE = "com.example.sigma.ACTION_HIDE_ORB"
        const val ACTION_TOGGLE = "com.example.sigma.ACTION_TOGGLE_ORB"
        const val ACTION_SET_STATE = "com.example.sigma.ACTION_SET_ORB_STATE"
        const val EXTRA_STATE = "orb_state"
        @Volatile var isShowing: Boolean = false
    }

    private var windowManager: WindowManager? = null
    private var orbView: SiriPlasmaOrbView? = null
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
            ACTION_SET_STATE -> {
                val state = intent.getStringExtra(EXTRA_STATE) ?: "idle"
                orbView?.setOrbState(state)
                return if (isShowing) START_STICKY else START_NOT_STICKY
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

        val sizePx = dp(68)
        val view = SiriPlasmaOrbView(this)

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
            x = resources.displayMetrics.widthPixels - sizePx - dp(12)
            y = (resources.displayMetrics.heightPixels * 0.65).toInt()
        }

        var downX = 0f
        var downY = 0f
        var initX = 0
        var initY = 0
        var moved = false

        view.setOnTouchListener { v, ev ->
            when (ev.action) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.rawX
                    downY = ev.rawY
                    initX = lp.x
                    initY = lp.y
                    moved = false
                    v.animate().scaleX(0.90f).scaleY(0.90f).setDuration(90).start()
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - downX).toInt()
                    val dy = (ev.rawY - downY).toInt()
                    if (abs(dx) > 10 || abs(dy) > 10) moved = true
                    lp.x = initX + dx
                    lp.y = initY + dy
                    try { windowManager?.updateViewLayout(v, lp) } catch (_: Throwable) {}
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    v.animate().scaleX(1f).scaleY(1f).setDuration(140).start()
                    if (ev.action == MotionEvent.ACTION_UP && !moved) {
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
            windowManager?.addView(view, lp)
            orbView = view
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
            v.stopAnim()
            try { windowManager?.removeView(v) } catch (_: Throwable) {}
        }
    }

    private class SiriPlasmaOrbView(context: Context) : View(context) {
        private val handler = Handler(Looper.getMainLooper())
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val addPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            xfermode = PorterDuffXfermode(PorterDuff.Mode.ADD)
        }
        private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
        }
        private val clipPath = Path()
        private var startMs = System.currentTimeMillis()
        private var energy = 0.25f
        private var targetEnergy = 0.25f
        private var speedMul = 1.0f
        private var targetSpeed = 1.0f
        private var running = false

        private data class Lobe(
            val r: Int, val g: Int, val b: Int,
            val freqA: Float, val freqB: Float, val phase: Float, val sizeRatio: Float
        )

        private val lobes = listOf(
            Lobe(34, 211, 238, 1.15f, 0.90f, 0.2f, 0.95f),  // cyan
            Lobe(99, 102, 241, 0.82f, 1.24f, 1.7f, 0.90f),  // indigo
            Lobe(139, 92, 246, 1.35f, 0.78f, 3.1f, 0.86f),  // violet
            Lobe(236, 72, 153, 0.96f, 1.12f, 4.4f, 0.82f),  // pink
            Lobe(45, 212, 191, 1.28f, 0.88f, 5.5f, 0.74f)   // mint
        )

        private val ticker = object : Runnable {
            override fun run() {
                if (!running) return
                invalidate()
                handler.postDelayed(this, 33L)
            }
        }

        init {
            setLayerType(LAYER_TYPE_SOFTWARE, null)
        }

        fun setOrbState(state: String) {
            when (state.lowercase()) {
                "listening" -> { targetEnergy = 0.95f; targetSpeed = 2.0f }
                "thinking" -> { targetEnergy = 0.70f; targetSpeed = 2.4f }
                "speaking" -> { targetEnergy = 1.15f; targetSpeed = 2.2f }
                else -> { targetEnergy = 0.25f; targetSpeed = 1.0f }
            }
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

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            if (w <= 0f || h <= 0f) return

            energy += (targetEnergy - energy) * 0.14f
            speedMul += (targetSpeed - speedMul) * 0.14f
            val t = ((System.currentTimeMillis() - startMs) / 1000f) * speedMul

            val cx = w / 2f
            val cy = h / 2f
            val baseR = min(w, h) * 0.36f
            val pulse = 1f + sin(t * 2.6f) * (0.025f + energy * 0.045f)
            val r = baseR * pulse

            // Soft Siri outer aura halo
            paint.shader = RadialGradient(
                cx, cy, r * 1.48f,
                intArrayOf(
                    Color.argb((110 + energy * 75).toInt().coerceIn(0, 255), 139, 92, 246),
                    Color.argb((65 + energy * 45).toInt().coerceIn(0, 255), 56, 217, 255),
                    Color.TRANSPARENT
                ),
                floatArrayOf(0.45f, 0.78f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(cx, cy, r * 1.48f, paint)

            // Clip inside plasma sphere
            canvas.save()
            clipPath.reset()
            clipPath.addCircle(cx, cy, r, Path.Direction.CW)
            canvas.clipPath(clipPath)

            // Deep Matte Cosmic Base
            paint.shader = null
            paint.color = Color.parseColor("#0B142C")
            canvas.drawCircle(cx, cy, r, paint)

            // Fluid plasma lobes
            val drift = r * (0.26f + energy * 0.18f)
            for (lobe in lobes) {
                val lx = cx + sin(t * lobe.freqA + lobe.phase) * drift
                val ly = cy + cos(t * lobe.freqB + lobe.phase * 1.3f) * drift
                val lr = r * lobe.sizeRatio
                addPaint.shader = RadialGradient(
                    lx, ly, lr,
                    intArrayOf(
                        Color.argb((175 + energy * 45).toInt().coerceIn(0, 255), lobe.r, lobe.g, lobe.b),
                        Color.argb(0, lobe.r, lobe.g, lobe.b)
                    ),
                    floatArrayOf(0f, 1f),
                    Shader.TileMode.CLAMP
                )
                canvas.drawCircle(lx, ly, lr, addPaint)
            }

            // Bright Siri specular reflection & edge glass sheen
            addPaint.shader = RadialGradient(
                cx - r * 0.28f, cy - r * 0.30f, r * 0.72f,
                intArrayOf(Color.argb(175, 255, 255, 255), Color.TRANSPARENT),
                floatArrayOf(0f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(cx - r * 0.28f, cy - r * 0.30f, r * 0.72f, addPaint)

            canvas.restore()

            // Crisp frosted silver rim
            rimPaint.strokeWidth = maxOf(1.5f, r * 0.045f)
            rimPaint.color = Color.argb(115, 245, 245, 245)
            canvas.drawCircle(cx, cy, r, rimPaint)
        }
    }
}
