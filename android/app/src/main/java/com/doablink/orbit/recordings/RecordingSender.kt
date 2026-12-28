package com.doablink.orbit.recordings

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import com.doablink.orbit.api.OrbitApi
import com.doablink.orbit.calllogs.CallLogReader
import com.doablink.orbit.shell.PhoneLink
import com.doablink.orbit.workers.OrbitSync
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import java.time.Instant

/** Sends the phone's own call recordings to the CRM, each one once. */
object RecordingSender {
    private const val DAY_MS = 86_400_000L
    private const val KEEP_TRYING_MS = 14L * DAY_MS
    private const val MAX_BYTES = 20L * 1024L * 1024L

    // Android stops background work after 10 minutes. The rest continues in a new run.
    private const val TIME_LIMIT_MS = 5L * 60_000L

    // The recorder may still be saving the last call.
    private const val SAVE_WAIT_MS = 10_000L
    private const val SAVE_WAITS = 2
    private const val FRESH_CALL_MS = 3L * 60_000L

    private val running = Mutex()

    /** Returns how many recordings were sent. `afterCall` waits a little for the recording of the call that just ended. */
    suspend fun send(context: Context, api: OrbitApi, deviceToken: String, afterCall: Boolean): Int {
        val tree = RecordingFolder.chosen(context) ?: return 0
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED) return 0
        if (!running.tryLock()) return 0
        try {
            val prefs = PhoneLink.prefs(context)
            if (!prefs.contains("recordingSince")) prefs.edit().putLong("recordingSince", System.currentTimeMillis() - DAY_MS).apply()
            val started = System.currentTimeMillis()
            var waits = if (afterCall) SAVE_WAITS else 0
            var sent = 0
            // A folder that was deleted or renamed must not stop the call sync. The app then asks for a new one.
            try {
                RecordingFolder.count(context, tree)
            } catch (_: Exception) {
                prefs.edit().putInt("recordingsFound", 0).apply()
                return 0
            }
            while (true) {
                val since = maxOf(prefs.getLong("recordingSince", started), started - KEEP_TRYING_MS)
                val calls = answeredCalls(context, since - DAY_MS)
                val files = RecordingFolder.list(context, tree, since)
                val done = prefs.getStringSet("recordingsDone", emptySet()).orEmpty().toMutableSet()
                // Forget files that are gone or too old, so this list stays short.
                done.retainAll(files.map { it.key }.toSet())
                val waiting = files.filter { it.key !in done }
                for (file in waiting) {
                    if (System.currentTimeMillis() - started > TIME_LIMIT_MS) {
                        OrbitSync.moreRecordings(context)
                        return sent
                    }
                    // Not a call of this phone: it stays on the phone and is never sent.
                    val call = RecordingMatcher.match(file.name, file.savedAt, calls) ?: continue
                    if (file.size <= MAX_BYTES && api.uploadRecording(deviceToken, context.contentResolver, file, call.phone, call.eventId)) {
                        sent += 1
                        prefs.edit().putInt("recordingsSent", prefs.getInt("recordingsSent", 0) + 1).apply()
                    }
                    done.add(file.key)
                    prefs.edit().putStringSet("recordingsDone", done.toSet()).apply()
                }
                val last = calls.maxByOrNull { it.endedAt }
                val lastIsFresh = last != null && System.currentTimeMillis() - last.endedAt < FRESH_CALL_MS
                val lastIsSaved = files.any { RecordingMatcher.match(it.name, it.savedAt, calls) == last }
                if (waits <= 0 || !lastIsFresh || lastIsSaved) return sent
                waits -= 1
                delay(SAVE_WAIT_MS)
            }
        } finally {
            running.unlock()
        }
    }

    private fun answeredCalls(context: Context, since: Long): List<RecordedCall> {
        val rows = CallLogReader.readSince(context, since)
        return (0 until rows.length()).map { rows.getJSONObject(it) }
            .filter { it.optInt("durationSeconds") > 0 && it.optString("phone").isNotBlank() }
            .map { RecordedCall(it.getString("androidEventId"), it.getString("phone"), Instant.parse(it.getString("startedAt")).toEpochMilli(), it.getInt("durationSeconds")) }
    }
}
