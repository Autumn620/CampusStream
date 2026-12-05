package com.campusstream.android.network

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.campusstream.android.net.TlsPinning
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class UploadProgress(
    val fileName: String,
    val bytesSent: Long,
    val totalBytes: Long,
) {
    val percent: Int?
        get() = if (totalBytes > 0L) ((bytesSent * 100L) / totalBytes).toInt().coerceIn(0, 100) else null
}

data class FileUploadResult(
    val ok: Boolean,
    val id: String = "",
    val fileName: String,
    val savedName: String = "",
    val savedPath: String = "",
    val sizeBytes: Long = 0L,
    val errorMessage: String = "",
)

/**
 * Streams an Android SAF document (`content://` Uri) over the pinned HTTPS channel
 * to `POST /api/files/upload` with `Authorization: Bearer <sessionToken>`,
 * `Content-Type: application/octet-stream`, `X-File-Name`, and live progress reporting.
 */
class SessionFileTransferHelper(private val context: Context) {

    interface Listener {
        fun onUploadStarted(fileName: String, totalBytes: Long)
        fun onUploadProgress(progress: UploadProgress)
        fun onUploadSucceeded(result: FileUploadResult)
        fun onUploadFailed(fileName: String, reason: String)
    }

    fun uploadDocumentAsync(
        uri: Uri,
        host: String,
        httpsPort: Int,
        expectedCertSha256: String?,
        bearerToken: String,
        listener: Listener,
    ) {
        Thread({
            val meta = resolveMeta(context.contentResolver, uri)
            val fileName = sanitizeFilename(meta.first)
            val totalBytes = meta.second

            if (bearerToken.isBlank()) {
                listener.onUploadFailed(fileName, "尚未完成设备鉴权，无法发送文件")
                return@Thread
            }

            listener.onUploadStarted(fileName, totalBytes)

            val baseClient = TlsPinning.buildPinnedClient(expectedCertSha256)
            val client = baseClient.newBuilder()
                .readTimeout(120, TimeUnit.SECONDS)
                .writeTimeout(120, TimeUnit.SECONDS)
                .callTimeout(0, TimeUnit.MILLISECONDS)
                .build()

            try {
                val streamingBody = object : RequestBody() {
                    override fun contentType() = "application/octet-stream".toMediaTypeOrNull()

                    override fun contentLength(): Long = if (totalBytes >= 0L) totalBytes else -1L

                    override fun writeTo(sink: BufferedSink) {
                        val stream = context.contentResolver.openInputStream(uri)
                            ?: throw IOException("无法读取所选文件")
                        stream.use { input ->
                            val buf = ByteArray(64 * 1024)
                            var sent = 0L
                            var lastNotifyMs = 0L
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                sink.write(buf, 0, read)
                                sent += read
                                val now = System.currentTimeMillis()
                                if (now - lastNotifyMs >= 120L || (totalBytes > 0L && sent >= totalBytes)) {
                                    lastNotifyMs = now
                                    listener.onUploadProgress(UploadProgress(fileName, sent, totalBytes))
                                }
                            }
                        }
                    }
                }

                val encodedName = encodeHeaderFilename(fileName)
                val request = Request.Builder()
                    .url("https://$host:$httpsPort/api/files/upload?name=$encodedName")
                    .header("Authorization", "Bearer $bearerToken")
                    .header("X-File-Name", encodedName)
                    .post(streamingBody)
                    .build()

                client.newCall(request).execute().use { resp ->
                    val rawBody = resp.body?.string().orEmpty()
                    val json = try {
                        if (rawBody.isNotBlank()) JSONObject(rawBody) else null
                    } catch (_: Exception) {
                        null
                    }
                    if (!resp.isSuccessful || json?.optBoolean("ok", true) == false) {
                        val errCode = json?.optString("error", "").orEmpty()
                        val errMsg = json?.optString("message", "").orEmpty()
                        val readable = when (errCode) {
                            "ERR_FILE_TOO_LARGE" -> "文件超过主机接收大小限制"
                            "ERR_UNAUTHORIZED", "ERR_INVALID_TOKEN" -> "会话令牌无效，请重连后再发送"
                            "ERR_FORBIDDEN_PATH", "ERR_INVALID_FILENAME" -> "文件名不合法"
                            else -> errMsg.ifEmpty { errCode }.ifEmpty { "HTTP ${resp.code}" }
                        }
                        listener.onUploadFailed(fileName, readable)
                        return@Thread
                    }
                    val savedName = json?.optString("savedName", fileName)?.ifBlank { fileName } ?: fileName
                    listener.onUploadSucceeded(
                        FileUploadResult(
                            ok = true,
                            id = json?.optString("id", "").orEmpty(),
                            fileName = fileName,
                            savedName = savedName,
                            savedPath = json?.optString("savedPath", "").orEmpty(),
                            sizeBytes = json?.optLong("sizeBytes", totalBytes) ?: totalBytes,
                        )
                    )
                }
            } catch (e: Exception) {
                listener.onUploadFailed(fileName, e.message ?: "上传失败")
            } finally {
                try { client.dispatcher.executorService.shutdown() } catch (_: Exception) {}
                try { client.connectionPool.evictAll() } catch (_: Exception) {}
            }
        }, "CampusFileUpload").apply {
            isDaemon = true
            start()
        }
    }

    private fun resolveMeta(resolver: ContentResolver, uri: Uri): Pair<String, Long> {
        var name = ""
        var size = -1L
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameIdx >= 0) name = cursor.getString(nameIdx).orEmpty()
                        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
                    }
                }
        } catch (_: Exception) {
        }
        if (name.isBlank()) {
            name = uri.lastPathSegment?.substringAfterLast('/')?.ifBlank { "shared_file.bin" } ?: "shared_file.bin"
        }
        return name to size
    }

    companion object {
        fun sanitizeFilename(rawName: String): String {
            val base = rawName
                .replace('\\', '/')
                .substringAfterLast('/')
                .replace("..", "_")
                .replace(Regex("[\\u0000-\\u001F<>:\"|?*]"), "_")
                .trim()
            return base.ifEmpty { "shared_file.bin" }
        }

        private fun encodeHeaderFilename(name: String): String {
            return URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        }
    }
}
