package com.example.sigma

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

class SigmaBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = context.getSharedPreferences(SigmaWakeService.PREFS, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(SigmaWakeService.KEY_BG_ENABLED, true)) return
        val svc = Intent(context, SigmaWakeService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(svc)
            } else {
                context.startService(svc)
            }
        } catch (_: Throwable) {}
    }
}
