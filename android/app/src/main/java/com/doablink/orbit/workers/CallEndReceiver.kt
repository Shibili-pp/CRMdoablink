package com.doablink.orbit.workers

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.telephony.TelephonyManager
import com.doablink.orbit.shell.PhoneLink

/** Android wakes this after every call, also when the app is closed, so the call is sent without opening the app. */
class CallEndReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != TelephonyManager.ACTION_PHONE_STATE_CHANGED) return
        if (intent.getStringExtra(TelephonyManager.EXTRA_STATE) != TelephonyManager.EXTRA_STATE_IDLE) return
        val prefs = PhoneLink.prefs(context)
        if (prefs.getString("deviceToken", null).isNullOrBlank()) return
        prefs.edit().putLong("callEndedAt", System.currentTimeMillis()).apply()
        OrbitSync.afterCall(context)
    }
}
