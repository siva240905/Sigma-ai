package com.example.sigma

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.sqrt

class SigmaWakeService : Service() {

    companion object {
        const val CHANNEL_ID = "sigma_bg_wake_channel"
        const val WAKE_ALERT_CHANNEL_ID = "sigma_wake_alert_channel"
        const val NOTIF_ID = 4242
        const val WAKE_ALERT_NOTIF_ID = 4243
        const val ACTION_STOP = "com.example.sigma.ACTION_STOP_BG"
        const val ACTION_WAKE_NOW = "com.example.sigma.ACTION_WAKE_NOW"
        const val ACTION_PAUSE_MIC = "com.example.sigma.ACTION_PAUSE_MIC"
        const val ACTION_RESUME_MIC = "com.example.sigma.ACTION_RESUME_MIC"
        const val PREFS = "sigma_native_prefs"
        const val KEY_BG_ENABLED = "bg_enabled"
        const val KEY_CLAP_ENABLED = "clap_enabled"
        @Volatile var isRunning: Boolean = false
        @Volatile var recorderReleased: Boolean = true
        @Volatile private var speechCaptureCancelled: Boolean = false
        @Volatile private var activeInstance: SigmaWakeService? = null

        fun pauseMicAndAwaitRelease(timeoutMs: Long = 400L) {
            val inst = activeInstance ?: return
            inst.pauseMicNow()
            val deadline = System.currentTimeMillis() + timeoutMs
            while (!recorderReleased && System.currentTimeMillis() < deadline) {
                try { Thread.sleep(15L) } catch (_: Throwable) { break }
            }
        }

        fun cancelSpeechCapture() {
            speechCaptureCancelled = true
        }

        fun captureSpeechWav(maxMs: Long = 7000L, onSpeechHeard: (() -> Unit)? = null): ByteArray? {
            pauseMicAndAwaitRelease(420L)
            speechCaptureCancelled = false
            val sampleRate = 16000
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ).coerceAtLeast(3200)

            var rec: AudioRecord? = null
            recorderReleased = false
            return try {
                rec = AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf * 2
                )
                if (rec.state != AudioRecord.STATE_INITIALIZED) return null
                rec.startRecording()

                val pcmOut = ByteArrayOutputStream(sampleRate * 8)
                val chunk = ShortArray(800) // 50ms chunks at 16kHz
                val startedAt = System.currentTimeMillis()
                var speechStarted = false
                var speechStartAt = 0L
                var lastVoiceAt = startedAt
                var noiseRms = 180.0
                var notifiedHeard = false

                while (!speechCaptureCancelled) {
                    val now = System.currentTimeMillis()
                    if (now - startedAt > maxMs) break
                    val read = rec.read(chunk, 0, chunk.size)
                    if (read <= 0) {
                        if (read < 0) break
                        Thread.sleep(20)
                        continue
                    }

                    var sumSq = 0.0
                    var peak = 0
                    val bytes = ByteBuffer.allocate(read * 2).order(ByteOrder.LITTLE_ENDIAN)
                    for (i in 0 until read) {
                        val s = chunk[i]
                        bytes.putShort(s)
                        val a = abs(s.toInt())
                        if (a > peak) peak = a
                        sumSq += a.toDouble() * a.toDouble()
                    }
                    pcmOut.write(bytes.array())
                    val rms = sqrt(sumSq / read)
                    val elapsed = now - startedAt

                    if (elapsed < 220L) {
                        noiseRms = noiseRms * 0.7 + rms * 0.3
                        continue
                    }

                    val voiceThreshold = maxOf(noiseRms * 2.1, 240.0)
                    val isVoice = rms > voiceThreshold || peak > maxOf((noiseRms * 5.0).toInt(), 900)
                    if (isVoice) {
                        if (!speechStarted) {
                            speechStarted = true
                            speechStartAt = now
                        }
                        lastVoiceAt = now
                        if (!notifiedHeard) {
                            notifiedHeard = true
                            onSpeechHeard?.invoke()
                        }
                    } else if (!speechStarted) {
                        noiseRms = noiseRms * 0.94 + rms * 0.06
                        if (elapsed > 3600L) break // no speech onset within 3.6s
                    } else {
                        // Stop ~900ms after trailing silence once at least 500ms of speech happened
                        if (now - lastVoiceAt > 900L && (now - speechStartAt) > 500L) break
                    }
                }

                if (!speechStarted || speechCaptureCancelled) return ByteArray(0)
                buildWavHeaderAndData(pcmOut.toByteArray(), sampleRate)
            } catch (_: Throwable) {
                null
            } finally {
                try { rec?.stop() } catch (_: Throwable) {}
                try { rec?.release() } catch (_: Throwable) {}
                recorderReleased = true
            }
        }

        private fun buildWavHeaderAndData(pcm: ByteArray, sampleRate: Int): ByteArray {
            val totalDataLen = pcm.size + 36
            val byteRate = sampleRate * 2
            val out = ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN)
            out.put("RIFF".toByteArray())
            out.putInt(totalDataLen)
            out.put("WAVE".toByteArray())
            out.put("fmt ".toByteArray())
            out.putInt(16) // PCM chunk size
            out.putShort(1) // PCM format
            out.putShort(1) // Mono
            out.putInt(sampleRate)
            out.putInt(byteRate)
            out.putShort(2) // Block align
            out.putShort(16) // Bits per sample
            out.put("data".toByteArray())
            out.putInt(pcm.size)
            out.put(pcm)
            return out.array()
        }
    }

    @Volatile private var listeningLoopActive = false
    @Volatile private var micPausedForSpeech = false
    @Volatile private var activeRecorder: AudioRecord? = null
    private var workerThread: Thread? = null

    private fun pauseMicNow() {
        micPausedForSpeech = true
        listeningLoopActive = false
        try { activeRecorder?.stop() } catch (_: Throwable) {}
        workerThread?.interrupt()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        isRunning = true
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(KEY_BG_ENABLED, false).apply()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_PAUSE_MIC) {
            pauseMicNow()
            workerThread = null
            return START_STICKY
        }

        if (intent?.action == ACTION_RESUME_MIC) {
            micPausedForSpeech = false
            val hasMicNow = ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            if (hasMicNow && getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_CLAP_ENABLED, true)) {
                startClapMonitor()
            }
            return START_STICKY
        }

        if (intent?.action == ACTION_WAKE_NOW) {
            launchSigmaListening()
        }

        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(KEY_BG_ENABLED, true).apply()
        val notif = buildNotification("Listening in background (double-clap or tap to wake)")
        val hasMic = ContextCompat.checkSelfPermission(this, android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && hasMic) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIF_ID, notif)
        }

        if (hasMic && !micPausedForSpeech && getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_CLAP_ENABLED, true)) {
            startClapMonitor()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        isRunning = false
        listeningLoopActive = false
        try { activeRecorder?.stop() } catch (_: Throwable) {}
        workerThread?.interrupt()
        workerThread = null
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Sigma Background Service",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps Sigma ready to wake in the background"
                setShowBadge(false)
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(ch)
            val alertCh = NotificationChannel(
                WAKE_ALERT_CHANNEL_ID,
                "Sigma Wake Alerts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Wakes Sigma when background double-clap is detected"
            }
            nm.createNotificationChannel(alertCh)
        }
    }

    private fun buildNotification(statusText: String): Notification {
        val wakeIntent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(MainActivity.EXTRA_WAKE, true)
        }
        val wakePi = PendingIntent.getActivity(
            this, 101, wakeIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val orbIntent = Intent(this, SigmaFloatingOrbService::class.java).apply {
            action = SigmaFloatingOrbService.ACTION_TOGGLE
        }
        val orbPi = PendingIntent.getService(
            this, 102, orbIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, SigmaWakeService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPi = PendingIntent.getService(
            this, 103, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher_round)
            .setContentTitle("SIGMA Online")
            .setContentText(statusText)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(wakePi)
            .addAction(0, "Speak", wakePi)
            .addAction(0, "Orb", orbPi)
            .addAction(0, "Stop", stopPi)
            .build()
    }

    private fun startClapMonitor() {
        if (listeningLoopActive) return
        listeningLoopActive = true
        workerThread = Thread {
            val sampleRate = 16000
            val minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            ).coerceAtLeast(2048)

            var recorder: AudioRecord? = null
            recorderReleased = false
            try {
                recorder = AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuf
                )
                activeRecorder = recorder
                if (recorder.state != AudioRecord.STATE_INITIALIZED) {
                    listeningLoopActive = false
                    return@Thread
                }
                recorder.startRecording()
                val buf = ShortArray(1024)
                var noiseFloor = 500.0
                var firstClapAt = 0L
                var lastTriggerAt = 0L

                while (listeningLoopActive && !Thread.currentThread().isInterrupted) {
                    val read = recorder.read(buf, 0, buf.size)
                    if (read <= 0) {
                        if (!listeningLoopActive) break
                        Thread.sleep(50)
                        continue
                    }
                    var peak = 0
                    var sum = 0L
                    for (i in 0 until read) {
                        val v = abs(buf[i].toInt())
                        if (v > peak) peak = v
                        sum += v
                    }
                    val avg = sum.toDouble() / read
                    val now = System.currentTimeMillis()
                    val isSharpClap = peak > 14000 && peak > noiseFloor * 6.0 && peak > avg * 3.5

                    if (isSharpClap && now - lastTriggerAt > 2500L) {
                        if (firstClapAt > 0L && (now - firstClapAt) in 140L..900L) {
                            firstClapAt = 0L
                            lastTriggerAt = now
                            launchSigmaListening()
                        } else if (now - firstClapAt > 180L) {
                            firstClapAt = now
                        }
                    } else {
                        noiseFloor = noiseFloor * 0.92 + avg * 0.08
                    }
                }
            } catch (_: Throwable) {
            } finally {
                if (activeRecorder === recorder) activeRecorder = null
                try { recorder?.stop() } catch (_: Throwable) {}
                try { recorder?.release() } catch (_: Throwable) {}
                recorderReleased = true
                listeningLoopActive = false
            }
        }.apply {
            name = "SigmaClapWakeThread"
            isDaemon = true
            start()
        }
    }

    private fun pulseVibration() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(VibratorManager::class.java)
                vm?.defaultVibrator?.vibrate(VibrationEffect.createOneShot(85, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v?.vibrate(VibrationEffect.createOneShot(85, VibrationEffect.DEFAULT_AMPLITUDE))
                } else {
                    @Suppress("DEPRECATION")
                    v?.vibrate(85)
                }
            }
        } catch (_: Throwable) {}
    }

    private fun launchSigmaListening() {
        pulseVibration()
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(MainActivity.EXTRA_WAKE, true)
        }
        val pi = PendingIntent.getActivity(
            this, 109, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        if (!Settings.canDrawOverlays(this)) {
            val wakeNotif = NotificationCompat.Builder(this, WAKE_ALERT_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher_round)
                .setContentTitle("SIGMA Awake")
                .setContentText("Tap to speak to Sigma (grant ORB overlay for instant auto-open)")
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setAutoCancel(true)
                .setFullScreenIntent(pi, true)
                .setContentIntent(pi)
                .build()
            try {
                getSystemService(NotificationManager::class.java)?.notify(WAKE_ALERT_NOTIF_ID, wakeNotif)
            } catch (_: Throwable) {}
        }
        try {
            startActivity(intent)
        } catch (_: Throwable) {
        }
    }
}
