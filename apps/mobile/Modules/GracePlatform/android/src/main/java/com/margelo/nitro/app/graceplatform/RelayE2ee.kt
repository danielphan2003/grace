package com.margelo.nitro.app.graceplatform

import android.content.Context
import java.io.IOException
import java.net.URLEncoder
import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import okhttp3.Headers
import okhttp3.Interceptor
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.BufferedSource
import okio.GzipSource
import okio.Source
import okio.Timeout
import okio.buffer
import org.json.JSONArray
import org.json.JSONObject

private val LOWER_HEX_DIGITS = "0123456789abcdef".toCharArray()

internal fun bytesToLowerHex(bytes: ByteArray, maxBytes: Int = bytes.size): String {
  val count = minOf(maxBytes, bytes.size)
  val out = CharArray(count * 2)
  for (i in 0 until count) {
    val value = bytes[i].toInt() and 0xff
    out[i * 2] = LOWER_HEX_DIGITS[value ushr 4]
    out[i * 2 + 1] = LOWER_HEX_DIGITS[value and 0x0f]
  }
  return String(out)
}

object RelayE2eeRegistry {
  const val VIRTUAL_HOST = "grace-relay.local"
  const val FRAME_VERSION_V2: Byte = 0x02
  const val NONCE_BYTES = 12
  const val TAG_BYTES = 16
  const val FRAME_MIN_BYTES = 1 + NONCE_BYTES + TAG_BYTES
  const val MAX_FRAME_BYTES = 128L * 1024L * 1024L
  const val CLIENT_AUTH_HEADER = "X-Grace-Relay-Client-Auth"
  private const val AAD_PREFIX_V2 = "grace-relay-v2|"
  private const val ENVIRONMENTS_KEY = "grace.environments.v1"

  private val random = SecureRandom()
  private val encryptCipher: ThreadLocal<Cipher> =
    ThreadLocal.withInitial<Cipher> { Cipher.getInstance("AES/GCM/NoPadding") }
  private val decryptCipher: ThreadLocal<Cipher> =
    ThreadLocal.withInitial<Cipher> { Cipher.getInstance("AES/GCM/NoPadding") }

  data class DerivedRelayConfig(
    val nodeId: String,
    val relayUrl: String,
    val e2eeKey: String,
    val encKey: ByteArray,
    val clientAuthProof: String,
  )

  @Volatile private var configs: Map<String, DerivedRelayConfig> = emptyMap()
  @Volatile private var initialized = false
  private val loadLock = Any()

  private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    return mac.doFinal(data)
  }

  private fun deriveConfig(relayUrlRaw: String, nodeIdRaw: String, e2eeKeyRaw: String): DerivedRelayConfig? {
    val relayUrl = relayUrlRaw.trim().trimEnd('/')
    val nodeId = nodeIdRaw.trim()
    val e2eeKey = e2eeKeyRaw.trim()
    if (
      (!relayUrl.startsWith("http://", ignoreCase = true) &&
        !relayUrl.startsWith("https://", ignoreCase = true)) ||
      nodeId.isEmpty() ||
      e2eeKey.isEmpty()
    ) {
      return null
    }
    val rootKey = try {
      Base64.getUrlDecoder().decode(e2eeKey)
    } catch (_: IllegalArgumentException) {
      return null
    }
    if (rootKey.size != 32) return null

    val encKey = hmacSha256(rootKey, "grace-e2ee-enc-v1".toByteArray(Charsets.UTF_8))
    val clientProofBytes = hmacSha256(rootKey, "grace-relay-client-auth-v1".toByteArray(Charsets.UTF_8))
    val clientAuthProof = bytesToLowerHex(clientProofBytes)
    return DerivedRelayConfig(
      nodeId = nodeId,
      relayUrl = relayUrl,
      e2eeKey = e2eeKey,
      encKey = encKey,
      clientAuthProof = clientAuthProof,
    )
  }

  private fun parseConfigs(
    json: String,
    extract: (JSONObject) -> JSONObject?,
  ): Map<String, DerivedRelayConfig> {
    val next = HashMap<String, DerivedRelayConfig>()
    runCatching {
      val arr = JSONArray(json)
      for (i in 0 until arr.length()) {
        val obj = extract(arr.optJSONObject(i) ?: continue) ?: continue
        val derived = deriveConfig(
          obj.optString("relayUrl", ""),
          obj.optString("nodeId", ""),
          obj.optString("e2eeKey", ""),
        ) ?: continue
        next[derived.nodeId] = derived
      }
    }
    return next.toMap()
  }

  fun setConfigsJson(json: String) {
    val next = parseConfigs(json) { it }
    synchronized(loadLock) {
      configs = next
      initialized = true
    }
  }

  fun ensureLoaded(context: Context?) {
    if (initialized || context == null) return
    synchronized(loadLock) {
      if (initialized) return
      val raw = HybridGracePlatform.readKvItem(context, ENVIRONMENTS_KEY)
      if (!raw.isNullOrBlank()) {
        configs = parseConfigs(raw) { it.optJSONObject("relay") }
      }
      initialized = true
    }
  }

  fun get(nodeId: String): DerivedRelayConfig? = configs[nodeId]

  fun encryptFrame(encKey: ByteArray, plaintext: ByteArray, context: String): ByteArray {
    val nonce = ByteArray(NONCE_BYTES)
    random.nextBytes(nonce)
    val cipher = encryptCipher.get() ?: Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(
      Cipher.ENCRYPT_MODE,
      SecretKeySpec(encKey, "AES"),
      GCMParameterSpec(TAG_BYTES * 8, nonce),
    )
    cipher.updateAAD((AAD_PREFIX_V2 + context).toByteArray(Charsets.UTF_8))
    val sealed = cipher.doFinal(plaintext)
    val frame = ByteArray(1 + NONCE_BYTES + sealed.size)
    frame[0] = FRAME_VERSION_V2
    System.arraycopy(nonce, 0, frame, 1, NONCE_BYTES)
    System.arraycopy(sealed, 0, frame, 1 + NONCE_BYTES, sealed.size)
    return frame
  }

  @Throws(IOException::class)
  fun decryptFrame(encKey: ByteArray, frame: ByteArray, context: String): ByteArray =
    decryptFrameWithCipher(
      decryptCipher.get() ?: Cipher.getInstance("AES/GCM/NoPadding"),
      SecretKeySpec(encKey, "AES"),
      frame,
      context,
    )

  @Throws(IOException::class)
  internal fun decryptFrameWithCipher(
    cipher: Cipher,
    key: SecretKeySpec,
    frame: ByteArray,
    context: String,
  ): ByteArray {
    if (frame.size < FRAME_MIN_BYTES) {
      throw IOException("Relay decryption failed")
    }
    return try {
      if (frame[0] != FRAME_VERSION_V2) throw IOException("Relay decryption failed")
      cipher.init(
        Cipher.DECRYPT_MODE,
        key,
        GCMParameterSpec(TAG_BYTES * 8, frame, 1, NONCE_BYTES),
      )
      cipher.updateAAD((AAD_PREFIX_V2 + context).toByteArray(Charsets.UTF_8))
      cipher.doFinal(frame, 1 + NONCE_BYTES, frame.size - (1 + NONCE_BYTES))
    } catch (e: GeneralSecurityException) {
      throw IOException("Relay decryption failed", e)
    }
  }
}

class RelayE2eeInterceptor(
  private val baseClient: OkHttpClient,
  private val contextProvider: (() -> Context?)? = null,
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val original = chain.request()
    val url = original.url
    if (!url.host.equals(RelayE2eeRegistry.VIRTUAL_HOST, ignoreCase = true)) {
      return chain.proceed(original)
    }

    contextProvider?.invoke()?.let { RelayE2eeRegistry.ensureLoaded(it) }

    val encodedPath = url.encodedPath
    if (encodedPath.length <= 1) {
      return errorResponse(original, 503, "Service Unavailable", "Missing relay nodeId")
    }
    val nodeId = url.pathSegments.firstOrNull().orEmpty()
    if (nodeId.isEmpty()) {
      return errorResponse(original, 503, "Service Unavailable", "Missing relay nodeId")
    }

    val config = RelayE2eeRegistry.get(nodeId)
      ?: return errorResponse(original, 503, "Service Unavailable", "Relay configuration unavailable")

    val secondSlash = encodedPath.indexOf('/', 1)
    val innerPathOnly = if (secondSlash >= 0) encodedPath.substring(secondSlash) else "/"
    val encodedQuery = url.encodedQuery
    val innerPath = if (encodedQuery != null) "$innerPathOnly?$encodedQuery" else innerPathOnly

    val headersObj = JSONObject()
    val reqHeaders = original.headers
    for (i in 0 until reqHeaders.size) {
      val name = reqHeaders.name(i)
      val value = reqHeaders.value(i)
      if (headersObj.has(name)) {
        headersObj.put(name, "${headersObj.getString(name)}, $value")
      } else {
        headersObj.put(name, value)
      }
    }
    val origBody = original.body
    if (origBody != null && origBody.contentType() != null && original.header("Content-Type") == null) {
      headersObj.put("Content-Type", origBody.contentType().toString())
    }

    val envelope = JSONObject()
      .put("method", original.method.uppercase(Locale.US))
      .put("path", innerPath)
      .put("headers", headersObj)
      .put("acceptTunnelEncoding", "gzip")

    if (origBody != null) {
      val buf = Buffer()
      origBody.writeTo(buf)
      envelope.put("bodyBase64", Base64.getEncoder().encodeToString(buf.readByteArray()))
    }

    val reqFrame = RelayE2eeRegistry.encryptFrame(
      config.encKey,
      envelope.toString().toByteArray(Charsets.UTF_8),
      "req",
    )

    val encodedNodeId = URLEncoder.encode(nodeId, "UTF-8").replace("+", "%20")
    val tunnelUrl = "${config.relayUrl}/api/relay/tunnel/$encodedNodeId"
    val tunnelReq = Request.Builder()
      .url(tunnelUrl)
      .post(reqFrame.toRequestBody(OCTET_STREAM))
      .header(RelayE2eeRegistry.CLIENT_AUTH_HEADER, config.clientAuthProof)
      .build()

    val relayRes = baseClient.newCall(tunnelReq).execute()
    if (!relayRes.isSuccessful) {
      val errCode = relayRes.code
      val errMsg = relayRes.message.ifEmpty { "Relay tunnel error" }
      val errText = relayRes.use { res ->
        runCatching { res.body?.string() }.getOrNull().orEmpty()
      }
      return errorResponse(original, errCode, errMsg, errText)
    }

    try {
      val relayBody = relayRes.body ?: throw IOException("Empty relay tunnel response")
      val source = relayBody.source()
      val headFrame = readLengthPrefixedFrame(source)
      val headPlain = RelayE2eeRegistry.decryptFrame(config.encKey, headFrame, "res-head")
      val headJson = JSONObject(String(headPlain, Charsets.UTF_8))
      val status = headJson.optInt("status", -1)
      if (status !in 100..599) {
        throw IOException("Invalid relay response head")
      }

      val resHeadersBuilder = Headers.Builder()
      val resHeadersObj = headJson.optJSONObject("headers")
      if (resHeadersObj != null) {
        val keys = resHeadersObj.keys()
        while (keys.hasNext()) {
          val k = keys.next()
          val v = resHeadersObj.optString(k, "")
          resHeadersBuilder.addUnsafeNonAscii(k, v)
        }
      }
      val resHeaders = resHeadersBuilder.build()
      val contentType = resHeaders["Content-Type"]?.toMediaTypeOrNull()

      if (status == 204 || status == 205 || status == 304) {
        val eofFrame = readLengthPrefixedFrame(source)
        val eofPlain = RelayE2eeRegistry.decryptFrame(config.encKey, eofFrame, "res-chunk:0")
        if (eofPlain.isNotEmpty()) {
          throw IOException("Unexpected body on empty-body status $status")
        }
        relayRes.close()
        return Response.Builder()
          .request(original)
          .protocol(Protocol.HTTP_1_1)
          .code(status)
          .message(statusMessage(status))
          .headers(resHeaders)
          .body(ByteArray(0).toResponseBody(contentType))
          .build()
      }

      val isGzipped = headJson.optString("tunnelEncoding", "") == "gzip"
      val contentLength = if (isGzipped) -1L else resHeaders["Content-Length"]?.toLongOrNull() ?: -1L
      val decryptingSource: Source = RelayDecryptingSource(relayRes, source, config.encKey)
      val decodedSource: Source = if (isGzipped) GzipSource(decryptingSource) else decryptingSource
      val bufferedDecrypting = decodedSource.buffer()
      val responseBody = object : ResponseBody() {
        override fun contentType(): MediaType? = contentType
        override fun contentLength(): Long = contentLength
        override fun source(): BufferedSource = bufferedDecrypting
      }

      return Response.Builder()
        .request(original)
        .protocol(Protocol.HTTP_1_1)
        .code(status)
        .message(statusMessage(status))
        .headers(resHeaders)
        .body(responseBody)
        .build()
    } catch (t: Throwable) {
      relayRes.close()
      if (t is IOException) throw t
      throw IOException("Relay tunnel failure", t)
    }
  }

  private class RelayDecryptingSource(
    private val relayRes: Response,
    private val upstream: BufferedSource,
    encKey: ByteArray,
  ) : Source {
    private val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    private val keySpec = SecretKeySpec(encKey, "AES")
    private val plainBuffer = Buffer()
    private var seq = 0L
    private var eofSeen = false
    private var closed = false

    override fun read(sink: Buffer, byteCount: Long): Long {
      if (closed) throw IOException("closed")
      if (byteCount < 0L) throw IllegalArgumentException("byteCount < 0: $byteCount")
      if (byteCount == 0L) return 0L

      while (plainBuffer.size == 0L) {
        if (eofSeen) return -1L
        val frame = try {
          readLengthPrefixedFrame(upstream)
        } catch (e: IOException) {
          throw IOException("Relay stream truncated before EOF", e)
        }
        val plain = RelayE2eeRegistry.decryptFrameWithCipher(cipher, keySpec, frame, "res-chunk:$seq")
        seq += 1L
        if (plain.isEmpty()) {
          eofSeen = true
          return -1L
        }
        plainBuffer.write(plain)
      }

      val toRead = minOf(byteCount, plainBuffer.size)
      return plainBuffer.read(sink, toRead)
    }

    override fun timeout(): Timeout = upstream.timeout()

    override fun close() {
      if (closed) return
      closed = true
      plainBuffer.clear()
      relayRes.close()
    }
  }

  companion object {
    private val OCTET_STREAM = "application/octet-stream".toMediaType()
    private val PLAIN_TEXT = "text/plain; charset=utf-8".toMediaType()

    @Throws(IOException::class)
    private fun readLengthPrefixedFrame(source: BufferedSource): ByteArray {
      val lenLong = source.readInt().toLong() and 0xFFFF_FFFFL
      if (lenLong > RelayE2eeRegistry.MAX_FRAME_BYTES) {
        throw IOException("Relay stream frame exceeds maximum size")
      }
      return source.readByteArray(lenLong)
    }

    private fun errorResponse(request: Request, code: Int, message: String, body: String): Response =
      Response.Builder()
        .request(request)
        .protocol(Protocol.HTTP_1_1)
        .code(code)
        .message(message)
        .body(body.toResponseBody(PLAIN_TEXT))
        .build()

    private fun statusMessage(code: Int): String =
      when (code) {
        200 -> "OK"
        204 -> "No Content"
        206 -> "Partial Content"
        304 -> "Not Modified"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        416 -> "Range Not Satisfiable"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        504 -> "Gateway Timeout"
        else -> "HTTP $code"
      }
  }
}
