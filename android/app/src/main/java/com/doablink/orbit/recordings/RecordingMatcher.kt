package com.doablink.orbit.recordings

/** An answered call from this phone's history. */
data class RecordedCall(val eventId: String, val phone: String, val startedAt: Long, val seconds: Int) {
    val endedAt get() = startedAt + seconds * 1_000L
}

object RecordingMatcher {
    // Clocks and rounding: a file can look finished slightly before the call.
    private const val EARLY_MS = 5_000L

    // The call history does not count ringing time, and the recorder needs a moment to save the file.
    private const val LATE_MS = 180_000L

    /**
     * The call a recording belongs to, or null when it is not a recording of a call.
     * The phone saves the file when the call ends, so the call that ended closest before that is the one.
     * A phone number in the file name decides when two calls are possible.
     */
    fun match(fileName: String, savedAt: Long, calls: List<RecordedCall>): RecordedCall? {
        val possible = calls
            .filter { savedAt - it.endedAt in -EARLY_MS..LATE_MS }
            .sortedBy { kotlin.math.abs(savedAt - it.endedAt) }
        val digits = fileName.filter { it.isDigit() }
        return possible.firstOrNull { call ->
            val number = call.phone.filter { it.isDigit() }.takeLast(10)
            number.length == 10 && digits.contains(number)
        } ?: possible.firstOrNull()
    }
}
