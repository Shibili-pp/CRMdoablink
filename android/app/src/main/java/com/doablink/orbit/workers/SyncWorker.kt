package com.doablink.orbit.workers

import android.Manifest
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.doablink.orbit.api.OrbitApi
import com.doablink.orbit.calllogs.CallLogReader
import com.doablink.orbit.contacts.ContactReader
import com.doablink.orbit.dial.DialAlerts
import com.doablink.orbit.recordings.RecordingFolder
import com.doablink.orbit.recordings.RecordingSender
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONArray

// A call is listed by its start time but appears only after it ends. Reading some hours again
// catches a call that was still going during the last sync. The server ignores repeats.
private const val CALL_OVERLAP_MS = 6L * 3_600_000L

// Contacts change rarely, so they are not sent again with every sync.
private const val CONTACTS_GAP_MS = 6L * 3_600_000L

// The phone writes a call to its history a moment after the call ends.
private const val CALL_LOG_DELAY_MS = 5_000L

// After this many failures in a row, wait for the next call or the next 15-minute sync.
private const val MAX_RETRIES = 3

class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val prefs = applicationContext.getSharedPreferences("orbit", Context.MODE_PRIVATE)
        val base = prefs.getString("apiBase", null) ?: return Result.failure()
        val deviceToken = prefs.getString("deviceToken", null) ?: return Result.failure()
        val api = OrbitApi(base)
        return try {
            if (inputData.getBoolean(AFTER_CALL, false)) delay(CALL_LOG_DELAY_MS)
            var readAt = System.currentTimeMillis()
            val events = sendCalls(api, prefs, deviceToken)
            var calls = events.length()
            val dial = api.nextDial(deviceToken)
            if (dial != null) {
                prefs.edit()
                    .putString("pendingDialId", dial.optString("id"))
                    .putString("pendingDialPhone", dial.optString("phone"))
                    .putString("pendingDialName", dial.optString("contactName"))
                    .apply()
                DialAlerts.show(applicationContext, dial.optString("id"), dial.optString("contactName"), dial.optString("phone"))
            }
            var contacts = 0
            val contactsAllowed = prefs.getBoolean("contactsSync", false)
            val contactsDue = System.currentTimeMillis() - prefs.getLong("lastContactSync", 0L) >= CONTACTS_GAP_MS
            if (contactsAllowed && contactsDue && ContextCompat.checkSelfPermission(applicationContext, Manifest.permission.READ_CONTACTS) == PackageManager.PERMISSION_GRANTED) {
                val rows = usableContacts(ContactReader.read(applicationContext))
                contacts = rows.length()
                api.syncContacts(deviceToken, rows)
                prefs.edit().putLong("lastContactSync", System.currentTimeMillis()).apply()
            }
            // Another call may have ended while this sync was running.
            var rounds = 0
            while (rounds < 5 && prefs.getLong("callEndedAt", 0L) > readAt - CALL_LOG_DELAY_MS + 1_000L) {
                delay(CALL_LOG_DELAY_MS)
                readAt = System.currentTimeMillis()
                calls = sendCalls(api, prefs, deviceToken).length()
                rounds += 1
            }
            // Last, because the calls must be in the CRM before their recordings.
            val recordings = RecordingSender.send(applicationContext, api, deviceToken, inputData.getBoolean(AFTER_CALL, false))
            // A call that ended while recordings were being sent must not wait for the next 15-minute sync.
            if (prefs.getLong("callEndedAt", 0L) > readAt) OrbitSync.moreRecordings(applicationContext)
            prefs.edit().remove("linkBroken").apply()
            remember("Sent $calls calls, $recordings recordings and $contacts contacts")
            Result.success()
        } catch (stopped: CancellationException) {
            throw stopped
        } catch (error: Exception) {
            remember(error.message ?: "Sync failed")
            val unlinked = (error.message ?: "").contains("not registered", ignoreCase = true)
            // Only when the refused link is still the current one: staff may have reconnected meanwhile.
            if (unlinked && prefs.getString("deviceToken", null) == deviceToken) prefs.edit().putBoolean("linkBroken", true).apply()
            if (unlinked || runAttemptCount >= MAX_RETRIES) Result.failure() else Result.retry()
        }
    }

    private fun sendCalls(api: OrbitApi, prefs: SharedPreferences, deviceToken: String): JSONArray {
        if (ContextCompat.checkSelfPermission(applicationContext, Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED) return JSONArray()
        val started = System.currentTimeMillis()
        val since = prefs.getLong("lastCallSync", started - 7L * 86_400_000L)
        val events = usable(CallLogReader.readSince(applicationContext, since - CALL_OVERLAP_MS))
        api.syncCalls(deviceToken, events, RecordingFolder.status(applicationContext))
        if (events.length() > 0) prefs.edit().putLong("lastCallSync", started).apply()
        return events
    }

    private fun remember(message: String) {
        applicationContext.getSharedPreferences("orbit", Context.MODE_PRIVATE).edit()
            .putString("lastSyncMessage", message)
            .putLong("lastSyncAt", System.currentTimeMillis())
            .apply()
    }

    companion object {
        const val AFTER_CALL = "afterCall"
    }

    private fun usable(events: JSONArray): JSONArray {
        val rows = JSONArray()
        for (index in 0 until events.length()) {
            val event = events.getJSONObject(index)
            if (event.optString("phone").isNotBlank() && event.optString("androidEventId").isNotBlank()) rows.put(event)
        }
        return rows
    }

    private fun usableContacts(events: JSONArray): JSONArray {
        val rows = JSONArray()
        for (index in 0 until events.length()) {
            val event = events.getJSONObject(index)
            if (event.optString("phone").isNotBlank() && event.optString("deviceContactId").isNotBlank()) rows.put(event)
        }
        return rows
    }
}
