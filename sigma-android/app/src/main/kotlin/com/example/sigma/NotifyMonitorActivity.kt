package com.example.sigma

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.WindowInsetsControllerCompat

class NotifyMonitorActivity : ComponentActivity() {

    private lateinit var toggleBtn: Button
    private lateinit var autoAttendBtn: Button
    private lateinit var accessBtn: Button
    private lateinit var urlInput: EditText
    private lateinit var secretInput: EditText
    private lateinit var waCheck: CheckBox
    private lateinit var igCheck: CheckBox
    private lateinit var testBtn: Button
    private lateinit var statusView: TextView
    private var monitorEnabled = false
    private var autoAttendEnabled = false

    private val contactPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> refreshUi() }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun styleBox(bgHex: String, strokeHex: String, radiusDp: Int = 12): GradientDrawable =
        GradientDrawable().apply {
            cornerRadius = dp(radiusDp).toFloat()
            setColor(Color.parseColor(bgHex))
            setStroke(dp(1), Color.parseColor(strokeHex))
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.BLACK
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.BLACK
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        monitorEnabled = SigmaNotifyConfig.isEnabled(this)
        autoAttendEnabled = SigmaNotifyConfig.isAutoAttendEnabled(this)

        val scroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#07090D"))
            fitsSystemWindows = true
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(24))
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleText = TextView(this).apply {
            text = "SIGMA NOTIFY"
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#22D3EE"))
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val backBtn = Button(this).apply {
            text = "BACK"
            textSize = 11f
            stateListAnimator = null
            setPadding(dp(12), dp(6), dp(12), dp(6))
            minimumHeight = 0
            minHeight = 0
            background = styleBox("#141820", "#2A3446", 14)
            setTextColor(Color.WHITE)
            setOnClickListener { finish() }
        }
        headerRow.addView(titleText)
        headerRow.addView(backBtn)
        root.addView(headerRow)

        val subText = TextView(this).apply {
            text = "Event-only bridge (0 polling, 0 wake lock). Continues running even if app closes."
            textSize = 12f
            setTextColor(Color.parseColor("#94A3B8"))
            setPadding(0, dp(6), 0, dp(16))
        }
        root.addView(subText)

        toggleBtn = Button(this).apply {
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            stateListAnimator = null
            setPadding(dp(16), dp(14), dp(16), dp(14))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
            setOnClickListener {
                monitorEnabled = !monitorEnabled
                persistInputs()
                if (monitorEnabled && !SigmaNotifyConfig.isAccessGranted(this@NotifyMonitorActivity)) {
                    openNotificationAccess()
                }
                refreshUi()
            }
        }
        root.addView(toggleBtn)

        accessBtn = Button(this).apply {
            text = "GRANT NOTIFICATION ACCESS"
            textSize = 12f
            stateListAnimator = null
            setPadding(dp(14), dp(10), dp(14), dp(10))
            background = styleBox("#1E1B12", "#F59E0B", 10)
            setTextColor(Color.parseColor("#FBBF24"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(14) }
            setOnClickListener { openNotificationAccess() }
        }
        root.addView(accessBtn)

        fun makeLabel(txt: String): TextView = TextView(this).apply {
            text = txt
            textSize = 12f
            setTextColor(Color.parseColor("#94A3B8"))
            setPadding(0, dp(6), 0, dp(4))
        }

        fun makeInput(hintText: String, initial: String, isSecret: Boolean = false): EditText = EditText(this).apply {
            hint = hintText
            setText(initial)
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.WHITE)
            textSize = 14f
            setSingleLine(true)
            if (isSecret) {
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            }
            background = styleBox("#0D1118", "#263143", 10)
            setPadding(dp(14), dp(12), dp(14), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }

        root.addView(makeLabel("Laptop Address (e.g. http://192.168.1.10:4242)"))
        urlInput = makeInput("http://192.168.x.x:4242", SigmaNotifyConfig.getLaptopUrl(this))
        root.addView(urlInput)

        root.addView(makeLabel("Secret Key (from Laptop Sigma Settings)"))
        secretInput = makeInput("Paste secret key", SigmaNotifyConfig.getSecret(this), isSecret = true)
        root.addView(secretInput)

        val checkRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(8), 0, dp(14))
        }
        waCheck = CheckBox(this).apply {
            text = "WhatsApp"
            isChecked = SigmaNotifyConfig.isWhatsAppEnabled(this@NotifyMonitorActivity)
            setTextColor(Color.WHITE)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnCheckedChangeListener { _, _ -> persistInputs() }
        }
        igCheck = CheckBox(this).apply {
            text = "Instagram"
            isChecked = SigmaNotifyConfig.isInstagramEnabled(this@NotifyMonitorActivity)
            setTextColor(Color.WHITE)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnCheckedChangeListener { _, _ -> persistInputs() }
        }
        checkRow.addView(waCheck)
        checkRow.addView(igCheck)
        root.addView(checkRow)

        autoAttendBtn = Button(this).apply {
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            stateListAnimator = null
            setPadding(dp(16), dp(12), dp(16), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
            setOnClickListener {
                autoAttendEnabled = !autoAttendEnabled
                persistInputs()
                if (autoAttendEnabled && ContextCompat.checkSelfPermission(this@NotifyMonitorActivity, Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
                    contactPermLauncher.launch(Manifest.permission.READ_CONTACTS)
                }
                refreshUi()
            }
        }
        root.addView(autoAttendBtn)

        testBtn = Button(this).apply {
            text = "TEST NOTIFICATION"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            stateListAnimator = null
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = styleBox("#083344", "#22D3EE", 12)
            setTextColor(Color.parseColor("#22D3EE"))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
            setOnClickListener { runTestSend() }
        }
        root.addView(testBtn)

        statusView = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.parseColor("#CBD5E1"))
            setPadding(0, dp(14), 0, 0)
        }
        root.addView(statusView)

        scroll.addView(root)
        setContentView(scroll)
        refreshUi()
    }

    override fun onResume() {
        super.onResume()
        refreshUi()
    }

    override fun onPause() {
        persistInputs()
        super.onPause()
    }

    private fun persistInputs() {
        SigmaNotifyConfig.saveSettings(
            this,
            enabled = monitorEnabled,
            laptopUrl = urlInput.text?.toString().orEmpty(),
            secret = secretInput.text?.toString().orEmpty(),
            waEnabled = waCheck.isChecked,
            igEnabled = igCheck.isChecked,
            autoAttendEnabled = autoAttendEnabled
        )
    }

    private fun openNotificationAccess() {
        try {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        } catch (_: Throwable) {}
    }

    private fun refreshUi() {
        val granted = SigmaNotifyConfig.isAccessGranted(this)
        accessBtn.visibility = if (granted) android.view.View.GONE else android.view.View.VISIBLE
        if (monitorEnabled) {
            toggleBtn.text = "MONITOR: ON"
            toggleBtn.background = styleBox("#052E16", "#22C55E", 12)
            toggleBtn.setTextColor(Color.parseColor("#4ADE80"))
        } else {
            toggleBtn.text = "MONITOR: OFF"
            toggleBtn.background = styleBox("#18181B", "#3F3F46", 12)
            toggleBtn.setTextColor(Color.parseColor("#E4E4E7"))
        }
        if (autoAttendEnabled) {
            autoAttendBtn.text = "AUTO ATTEND WA CALLS: ON (2 RINGS / CONTACTS ONLY)"
            autoAttendBtn.background = styleBox("#052E16", "#22C55E", 12)
            autoAttendBtn.setTextColor(Color.parseColor("#4ADE80"))
        } else {
            autoAttendBtn.text = "AUTO ATTEND WA CALLS: OFF"
            autoAttendBtn.background = styleBox("#18181B", "#3F3F46", 12)
            autoAttendBtn.setTextColor(Color.parseColor("#E4E4E7"))
        }
        if (statusView.text.isNullOrBlank()) {
            statusView.text = when {
                !granted -> "Tap GRANT NOTIFICATION ACCESS and enable Sigma Notification Monitor."
                monitorEnabled -> "Active: forwarding checked notifications when they arrive."
                else -> "Ready. Enter laptop address + secret, then tap MONITOR: OFF -> ON."
            }
        }
    }

    private fun runTestSend() {
        persistInputs()
        val url = urlInput.text?.toString().orEmpty()
        val secret = secretInput.text?.toString().orEmpty()
        statusView.text = "Sending test to ${SigmaNotifyConfig.normalizeEndpoint(url)}..."
        statusView.setTextColor(Color.parseColor("#22D3EE"))
        Thread {
            val (ok, msg) = SigmaNotifyConfig.sendWithRetry(
                endpoint = url,
                app = if (waCheck.isChecked) "WhatsApp" else if (igCheck.isChecked) "Instagram" else "Phone",
                title = "அம்மா",
                text = "சாப்பிட்டியா?",
                secret = secret
            )
            runOnUiThread {
                statusView.text = if (ok) "Test delivered to Laptop Pill! ($msg)" else "Failed: $msg"
                statusView.setTextColor(Color.parseColor(if (ok) "#4ADE80" else "#F87171"))
            }
        }.start()
    }
}
