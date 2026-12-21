package com.example.sigma

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioManager
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicBoolean

class SigmaScreenMirrorService : Service() {

    companion object {
        const val CHANNEL_ID = "sigma_screen_mirror_channel"
        const val NOTIF_ID = 4245
        const val ACTION_START = "com.example.sigma.ACTION_START_MIRROR"
        const val ACTION_STOP = "com.example.sigma.ACTION_STOP_MIRROR"
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_DATA_INTENT = "data_intent"
        @Volatile var isMirroring: Boolean = false
    }

    private var projection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var captureThread: HandlerThread? = null
    private var captureHandler: Handler? = null
    private var pollThread: Thread? = null
    private var screenW = 1080
    private var screenH = 2400
    private var captureW = 540
    private var captureH = 1200
    private var lastSentAt = 0L
    private val uploading = AtomicBoolean(false)
    @Volatile private var running = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopMirror()
            stopSelf()
            return START_NOT_STICKY
        }

        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED) ?: Activity.RESULT_CANCELED
        @Suppress("DEPRECATION")
        val dataIntent: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent?.getParcelableExtra(EXTRA_DATA_INTENT, Intent::class.java)
        } else {
            intent?.getParcelableExtra(EXTRA_DATA_INTENT)
        }

        if (resultCode != Activity.RESULT_OK || dataIntent == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notif = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIF_ID, notif)
        }

        startMirror(resultCode, dataIntent)
        return START_STICKY
    }

    override fun onDestroy() {
        stopMirror()
        super.onDestroy()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "Sigma Screen Mirror", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(): Notification {
        val stopIntent = Intent(this, SigmaScreenMirrorService::class.java).apply { action = ACTION_STOP }
        val stopPi = PendingIntent.getService(this, 301, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val openIntent = Intent(this, MainActivity::class.java).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP) }
        val openPi = PendingIntent.getActivity(this, 302, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher_round)
            .setContentTitle("SIGMA Phone Mirror Active")
            .setContentText("Streaming phone display to your laptop")
            .setOngoing(true)
            .setContentIntent(openPi)
            .addAction(0, "Stop", stopPi)
            .build()
    }

    private fun readDisplayMetrics() {
        val wm = getSystemService(WINDOW_SERVICE) as WindowManager
        val density: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val b = wm.currentWindowMetrics.bounds
            screenW = b.width().coerceAtLeast(360)
            screenH = b.height().coerceAtLeast(640)
            density = resources.displayMetrics.densityDpi
        } else {
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(dm)
            screenW = dm.widthPixels.coerceAtLeast(360)
            screenH = dm.heightPixels.coerceAtLeast(640)
            density = dm.densityDpi
        }
        val targetW = 480
        captureW = targetW
        captureH = ((targetW.toFloat() / screenW.toFloat()) * screenH).toInt().coerceAtLeast(480)
        // Store density in member via captureDensity
        captureDensity = density
    }

    private var captureDensity = 240

    private fun startMirror(resultCode: Int, dataIntent: Intent) {
        stopMirror()
        readDisplayMetrics()
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        val proj = mpm.getMediaProjection(resultCode, dataIntent) ?: run {
            stopSelf()
            return
        }
        projection = proj
        running = true
        isMirroring = true

        val ht = HandlerThread("SigmaMirrorCapture").apply { start() }
        captureThread = ht
        val handler = Handler(ht.looper)
        captureHandler = handler

        proj.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                stopMirror()
                stopSelf()
            }
        }, handler)

        val reader = ImageReader.newInstance(captureW, captureH, PixelFormat.RGBA_8888, 2)
        imageReader = reader
        reader.setOnImageAvailableListener({ r ->
            val img = try { r.acquireLatestImage() } catch (_: Throwable) { null } ?: return@setOnImageAvailableListener
            try {
                val now = System.currentTimeMillis()
                if (!running || now - lastSentAt < 105L || !uploading.compareAndSet(false, true)) {
                    return@setOnImageAvailableListener
                }
                lastSentAt = now
                val plane = img.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * captureW
                val rawBmp = Bitmap.createBitmap(captureW + rowPadding / pixelStride, captureH, Bitmap.Config.ARGB_8888)
                rawBmp.copyPixelsFromBuffer(buffer)
                val cropped = if (rowPadding > 0) Bitmap.createBitmap(rawBmp, 0, 0, captureW, captureH) else rawBmp
                if (cropped !== rawBmp) rawBmp.recycle()

                val out = ByteArrayOutputStream(32768)
                cropped.compress(Bitmap.CompressFormat.JPEG, 54, out)
                cropped.recycle()
                val jpeg = out.toByteArray()

                Thread {
                    try { uploadFrame(jpeg) } finally { uploading.set(false) }
                }.start()
            } catch (_: Throwable) {
                uploading.set(false)
            } finally {
                try { img.close() } catch (_: Throwable) {}
            }
        }, handler)

        virtualDisplay = proj.createVirtualDisplay(
            "SigmaPhoneMirror",
            captureW,
            captureH,
            captureDensity,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            reader.surface,
            null,
            handler
        )

        startInputPoller()
    }

    private fun uploadFrame(jpeg: ByteArray) {
        val pcUrl = SigmaHeadlessEngine.getPcUrl(this)
        if (pcUrl.isEmpty()) return
        val pin = SigmaHeadlessEngine.getPcPin(this)
        try {
            val conn = SigmaHeadlessEngine.openPcOrLanConnection("$pcUrl/api/phone/screen-frame").apply {
                requestMethod = "POST"
                connectTimeout = 2500
                readTimeout = 2500
                doOutput = true
                setRequestProperty("Content-Type", "image/jpeg")
                if (pin.isNotEmpty()) setRequestProperty("x-sigma-pin", pin)
                setRequestProperty("x-screen-w", screenW.toString())
                setRequestProperty("x-screen-h", screenH.toString())
                setRequestProperty("x-accessibility", if (SigmaAccessibilityService.isEnabled()) "1" else "0")
            }
            conn.outputStream.use { it.write(jpeg) }
            conn.responseCode
            conn.disconnect()
        } catch (_: Throwable) {}
    }

    private fun startInputPoller() {
        pollThread = Thread {
            while (running && !Thread.currentThread().isInterrupted) {
                val pcUrl = SigmaHeadlessEngine.getPcUrl(this)
                if (pcUrl.isEmpty()) {
                    try { Thread.sleep(1000L) } catch (_: Throwable) { break }
                    continue
                }
                val pin = SigmaHeadlessEngine.getPcPin(this)
                try {
                    val conn = SigmaHeadlessEngine.openPcOrLanConnection("$pcUrl/api/phone/input/poll").apply {
                        requestMethod = "GET"
                        connectTimeout = 3000
                        readTimeout = 16000
                        if (pin.isNotEmpty()) setRequestProperty("x-sigma-pin", pin)
                    }
                    if (conn.responseCode in 200..299) {
                        val raw = conn.inputStream.bufferedReader().use { it.readText() }
                        val obj = JSONObject(raw)
                        val arr = obj.optJSONArray("events")
                        if (arr != null) {
                            for (i in 0 until arr.length()) {
                                val ev = arr.optJSONObject(i) ?: continue
                                handleRemoteInput(ev)
                            }
                        }
                    } else {
                        Thread.sleep(500L)
                    }
                    conn.disconnect()
                } catch (_: Throwable) {
                    try { Thread.sleep(600L) } catch (_: Throwable) { break }
                }
            }
        }.apply {
            name = "SigmaMirrorInputPoll"
            isDaemon = true
            start()
        }
    }

    private fun handleRemoteInput(ev: JSONObject) {
        val type = ev.optString("type", "").lowercase()
        val acc = SigmaAccessibilityService.instance
        when (type) {
            "stop" -> {
                stopMirror()
                stopSelf()
            }
            "vol_up" -> {
                val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
            }
            "vol_down" -> {
                val am = getSystemService(Context.AUDIO_SERVICE) as AudioManager
                am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
            }
            "tap" -> acc?.dispatchTap(ev.optDouble("x", 0.5).toFloat(), ev.optDouble("y", 0.5).toFloat())
            "swipe" -> acc?.dispatchSwipe(
                ev.optDouble("x1", 0.5).toFloat(),
                ev.optDouble("y1", 0.7).toFloat(),
                ev.optDouble("x2", 0.5).toFloat(),
                ev.optDouble("y2", 0.3).toFloat(),
                ev.optLong("durationMs", 280L)
            )
            "back" -> acc?.performBack()
            "home" -> acc?.performHome()
            "recents" -> acc?.performRecents()
            "notifications" -> acc?.openNotifications()
            "text" -> acc?.typeText(ev.optString("text", ""))
            "backspace" -> acc?.backspaceText()
        }
    }

    private fun stopMirror() {
        running = false
        isMirroring = false
        pollThread?.interrupt()
        pollThread = null
        try { virtualDisplay?.release() } catch (_: Throwable) {}
        virtualDisplay = null
        try { imageReader?.close() } catch (_: Throwable) {}
        imageReader = null
        try { projection?.stop() } catch (_: Throwable) {}
        projection = null
        try { captureThread?.quitSafely() } catch (_: Throwable) {}
        captureThread = null
        captureHandler = null
        stopForeground(STOP_FOREGROUND_REMOVE)
    }
}
