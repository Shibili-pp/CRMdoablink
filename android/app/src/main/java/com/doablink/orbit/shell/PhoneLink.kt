package com.doablink.orbit.shell

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.doablink.orbit.api.OrbitApi
import com.doablink.orbit.home.HomeActivity
import com.doablink.orbit.recordings.RecordingFolder
import com.doablink.orbit.workers.OrbitSync
import org.json.JSONObject
import java.util.UUID

// Brands that stop closed apps unless Autostart is on.
private val AUTOSTART_MAKERS = listOf("xiaomi", "redmi", "poco", "oppo", "realme", "vivo", "oneplus", "tecno", "infinix", "itel", "huawei", "honor")

object PhoneLink {
    const val VERSION = "0.3.8"
    const val WEB = "https://crmorbit.doablink.workers.dev/"
    const val API = "https://d2ryg5u6165s5j.cloudfront.net/api/v1"
    const val HOST = "crmorbit.doablink.workers.dev"

    const val BOOT = """
      (function(){
        if (window.__orbitBoot) return;
        window.__orbitBoot = true;
        function saved(){
          try { return (window.OrbitNative && OrbitNative.savedAccess()) || ''; }
          catch (e) { return ''; }
        }
        try {
          var token = saved();
          if (token && !sessionStorage.getItem('orbit_access')) sessionStorage.setItem('orbit_access', token);
        } catch (e) {}
        function report(){
          try {
            var current = sessionStorage.getItem('orbit_access') || '';
            if (window.OrbitNative) OrbitNative.onSession(current);
          } catch (e) {}
        }
        report();
        setInterval(report, 1500);
        function hook(){
          try {
            var proto = HTMLAnchorElement.prototype;
            if (!proto || proto.__orbitHook) return;
            proto.__orbitHook = true;
            var nativeClick = proto.click;
            proto.click = function(){
              var self = this;
              if (self.href && self.href.indexOf('blob:') === 0 && self.download) {
                fetch(self.href).then(function(response){ return response.blob(); }).then(function(blob){
                  var reader = new FileReader();
                  reader.onloadend = function(){
                    var data = String(reader.result || '');
                    var id = String(Date.now()) + Math.random();
                    var size = 400000;
                    var parts = Math.max(1, Math.ceil(data.length / size));
                    for (var index = 0; index < parts; index++) {
                      OrbitNative.downloadChunk(id, self.download || 'download', index, parts, data.substring(index * size, (index + 1) * size));
                    }
                  };
                  reader.readAsDataURL(blob);
                }).catch(function(){ nativeClick.call(self); });
                return;
              }
              return nativeClick.call(self);
            };
          } catch (e) {}
        }
        hook();
        document.addEventListener('DOMContentLoaded', hook);
      })();
    """

    fun prefs(context: Context) = context.getSharedPreferences("orbit", Context.MODE_PRIVATE)

    fun ensureApi(context: Context) {
        prefs(context).edit().putString("apiBase", API).apply()
    }

    fun deviceId(context: Context): String {
        val stored = prefs(context).getString("deviceId", null)
        if (!stored.isNullOrBlank()) return stored
        val androidId = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        val id = if (androidId.isNullOrBlank()) UUID.randomUUID().toString() else androidId
        prefs(context).edit().putString("deviceId", id).apply()
        return id
    }

    fun subject(token: String): String? {
        val parts = token.split('.')
        if (parts.size < 2) return null
        return try {
            val payload = String(Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8)
            JSONObject(payload).optString("sub").ifBlank { null }
        } catch (_: Exception) {
            null
        }
    }

    fun register(context: Context, access: String, callLog: Boolean, contacts: Boolean) {
        ensureApi(context)
        val token = OrbitApi(API).registerDevice(access, deviceId(context), callLog, contacts)
        prefs(context).edit()
            .putString("deviceToken", token)
            .putBoolean("contactsSync", contacts)
            .putBoolean("callLogGranted", callLog)
            .putString("linkedSub", subject(access))
            .remove("lastContactSync")
            .remove("linkBroken")
            .apply()
        OrbitSync.schedule(context)
        OrbitSync.now(context)
        showPhoneSettings(context)
    }

    fun allowed(context: Context, permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    fun needsAutostart(): Boolean {
        val maker = Build.MANUFACTURER.lowercase()
        return AUTOSTART_MAKERS.any { maker.contains(it) }
    }

    /** True when this phone sends its calls for the person who is signed in. */
    fun linked(context: Context): Boolean {
        val prefs = prefs(context)
        if (prefs.getString("deviceToken", null).isNullOrBlank() || prefs.getBoolean("linkBroken", false)) return false
        val owner = prefs.getString("linkedSub", null)
        val signedIn = prefs.getString("webAccess", null)?.let { subject(it) }
        return owner == null || signedIn == null || owner == signedIn
    }

    /** Everything the Phone connection page shows. */
    fun status(context: Context): JSONObject {
        val prefs = prefs(context)
        return JSONObject()
            .put("version", VERSION)
            .put("linked", linked(context))
            .put("callLog", allowed(context, Manifest.permission.READ_CALL_LOG))
            .put("phoneState", allowed(context, Manifest.permission.READ_PHONE_STATE))
            .put("recordings", RecordingFolder.status(context))
            .put("battery", context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName))
            .put("contacts", allowed(context, Manifest.permission.READ_CONTACTS) && prefs.getBoolean("contactsSync", false))
            .put("notifications", NotificationManagerCompat.from(context).areNotificationsEnabled())
            .put("autostart", needsAutostart())
            .put("lastSyncAt", prefs.getLong("lastSyncAt", 0L))
            .put("lastSyncMessage", prefs.getString("lastSyncMessage", "").orEmpty())
    }

    fun showPhoneSettings(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel("orbit-sync", "Phone sync", NotificationManager.IMPORTANCE_LOW))
        }
        val open = PendingIntent.getActivity(
            context,
            21,
            Intent(context, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val note = prefs(context).getString("lastSyncMessage", "Calls are sent after they end")
        val notification = NotificationCompat.Builder(context, "orbit-sync")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Call history sync")
            .setContentText(note)
            .setContentIntent(open)
            .build()
        manager.notify(21, notification)
    }
}
