package com.doablink.orbit.workers

import android.content.Context
import android.os.Build
import android.os.SystemClock
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit

object OrbitSync {
    private const val PERIODIC = "orbit-call-sync"
    private const val ONCE = "orbit-call-sync-now"
    private const val AFTER_CALL = "orbit-call-sync-after-call"
    private const val RECORDINGS = "orbit-recordings-left"

    fun schedule(context: Context) {
        val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        val request = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES).setConstraints(constraints).build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    private const val OPEN_GAP_MS = 60_000L
    private var lastOpenSync = 0L

    /** Sends new calls when the app is opened or returned to, at most about once a minute. */
    fun onOpen(context: Context) {
        val time = SystemClock.elapsedRealtime()
        val wait = if (lastOpenSync == 0L) 0L else maxOf(0L, lastOpenSync + OPEN_GAP_MS - time)
        if (wait == 0L) lastOpenSync = time
        schedule(context)
        now(context, wait)
    }

    /** Runs straight after a call. A sync that is already waiting or running picks up this call too. */
    fun afterCall(context: Context) {
        val request = OneTimeWorkRequestBuilder<SyncWorker>()
            .setInputData(workDataOf(SyncWorker.AFTER_CALL to true))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        // Older Android versions would need a visible notification for this, so they use normal work.
        if (Build.VERSION.SDK_INT >= 31) request.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        WorkManager.getInstance(context).enqueueUniqueWork(AFTER_CALL, ExistingWorkPolicy.KEEP, request.build())
    }

    fun now(context: Context, delayMs: Long = 0L) {
        val request = OneTimeWorkRequestBuilder<SyncWorker>()
            .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(ONCE, ExistingWorkPolicy.REPLACE, request)
    }

    /** Continues with the recordings that did not fit in one run. */
    fun moreRecordings(context: Context) {
        val request = OneTimeWorkRequestBuilder<SyncWorker>()
            .setInitialDelay(10, TimeUnit.SECONDS)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(RECORDINGS, ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }

    fun stop(context: Context) {
        val manager = WorkManager.getInstance(context)
        manager.cancelUniqueWork(PERIODIC)
        manager.cancelUniqueWork(ONCE)
        manager.cancelUniqueWork(AFTER_CALL)
        manager.cancelUniqueWork(RECORDINGS)
    }
}
