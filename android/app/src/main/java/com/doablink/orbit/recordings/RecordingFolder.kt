package com.doablink.orbit.recordings

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import com.doablink.orbit.shell.PhoneLink
import org.json.JSONObject

/** The folder where this phone's own dialer saves call recordings. Staff choose it once. */
object RecordingFolder {
    data class AudioFile(val uri: Uri, val name: String, val mime: String, val savedAt: Long, val size: Long) {
        val key get() = "$name|$savedAt"
    }

    private const val MAX_DEPTH = 3
    private const val STORAGE = "com.android.externalstorage.documents"
    private val TYPES = mapOf(
        "m4a" to "audio/mp4", "mp4" to "audio/mp4", "aac" to "audio/aac", "mp3" to "audio/mpeg",
        "amr" to "audio/amr", "3gp" to "audio/3gpp", "wav" to "audio/wav", "ogg" to "audio/ogg", "opus" to "audio/ogg"
    )

    fun save(context: Context, uri: Uri) {
        context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val prefs = PhoneLink.prefs(context)
        val edit = prefs.edit().putString("recordingTree", uri.toString())
        // Older recordings stay on the phone: only the last day and everything after it is sent.
        if (!prefs.contains("recordingSince")) edit.putLong("recordingSince", System.currentTimeMillis() - 86_400_000L)
        edit.apply()
    }

    /** The chosen folder, or null when none is chosen or the phone has taken the access back. */
    fun chosen(context: Context): Uri? {
        val saved = PhoneLink.prefs(context).getString("recordingTree", null) ?: return null
        val uri = Uri.parse(saved)
        return uri.takeIf { context.contentResolver.persistedUriPermissions.any { row -> row.uri == uri && row.isReadPermission } }
    }

    /** Counts the audio files in the folder and remembers the number for `status`. */
    fun count(context: Context, tree: Uri): Int {
        val found = list(context, tree, 0L).size
        PhoneLink.prefs(context).edit().putInt("recordingsFound", found).apply()
        return found
    }

    /** What this phone has set up: the folder, how many recordings it holds and how many were sent. */
    fun status(context: Context): JSONObject {
        val prefs = PhoneLink.prefs(context)
        val tree = chosen(context)
        val name = tree?.let { runCatching { DocumentsContract.getTreeDocumentId(it).substringAfter(':') }.getOrNull() }.orEmpty()
        return JSONObject()
            .put("chosen", tree != null)
            .put("folder", name)
            .put("found", if (tree == null) 0 else prefs.getInt("recordingsFound", 0))
            .put("sent", prefs.getInt("recordingsSent", 0))
    }

    /** Where the folder chooser opens. When a phone has no such folder, Android opens its default place. */
    fun suggestion(): Uri {
        val maker = Build.MANUFACTURER.lowercase()
        val path = when {
            maker.contains("samsung") -> "Recordings/Call"
            maker.contains("xiaomi") || maker.contains("redmi") || maker.contains("poco") -> "MIUI/sound_recorder/call_rec"
            else -> "Recordings"
        }
        return DocumentsContract.buildDocumentUri(STORAGE, "primary:$path")
    }

    /** Audio files saved after `since`, oldest first. */
    fun list(context: Context, tree: Uri, since: Long): List<AudioFile> {
        val found = mutableListOf<AudioFile>()
        collect(context, tree, DocumentsContract.getTreeDocumentId(tree), since, 0, found)
        return found.sortedBy { it.savedAt }
    }

    private fun collect(context: Context, tree: Uri, folderId: String, since: Long, depth: Int, found: MutableList<AudioFile>) {
        val folders = mutableListOf<String>()
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_SIZE
        )
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, folderId)
        context.contentResolver.query(children, columns, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0) ?: continue
                val name = cursor.getString(1).orEmpty()
                val type = cursor.getString(2).orEmpty()
                if (type == DocumentsContract.Document.MIME_TYPE_DIR) {
                    folders.add(id)
                    continue
                }
                val mime = TYPES[name.substringAfterLast('.', "").lowercase()] ?: type.takeIf { it.startsWith("audio/") } ?: continue
                val savedAt = cursor.getLong(3)
                val size = cursor.getLong(4)
                if (savedAt <= since || size <= 0L) continue
                found.add(AudioFile(DocumentsContract.buildDocumentUriUsingTree(tree, id), name, mime, savedAt, size))
            }
        }
        if (depth < MAX_DEPTH) folders.forEach { collect(context, tree, it, since, depth + 1, found) }
    }
}
