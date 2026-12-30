package com.margelo.nitro.app.graceplatform

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.media.MediaMetadataRetriever
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.util.Log
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

class HybridGracePlatform : HybridGracePlatformSpec() {
  private val random = SecureRandom()
  private val baseHttp = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .build()
  private val http = baseHttp.newBuilder()
    .addInterceptor(RelayE2eeInterceptor(baseHttp) { context() })
    .build()
  private val downloadExecutor = Executors.newFixedThreadPool(4) { runnable ->
    Thread(runnable, "grace-offline-dl").apply { isDaemon = true }
  }
  private val artworkExecutor = Executors.newFixedThreadPool(4) { runnable ->
    Thread(runnable, "grace-artwork").apply { isDaemon = true }
  }
  private val kvWriteExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "grace-kv-io").apply { isDaemon = true }
  }
  private val pinIndexFlushScheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
    Thread(runnable, "grace-pin-index-flush").apply { isDaemon = true }
  }
  private val inFlightCoverLoads = ConcurrentHashMap<String, CompletableFuture<ByteArray?>>()
  private val coverCacheWrites = AtomicInteger(0)
  private val coverCacheBytes = AtomicLong(-1L)
  private val coverCacheLock = Any()
  private var cachedPinIndex: MutableMap<String, String>? = null
  @Volatile private var offlineDirCache: File? = null
  @Volatile private var offlineCoversDirCache: File? = null
  @Volatile private var offlineLyricsDirCache: File? = null
  @Volatile private var localCoversDirCache: File? = null
  @Volatile private var coverCacheDirCache: File? = null
  private val pinIndexGeneration = AtomicLong(0L)
  private var pinIndexDirty = false
  private var pinIndexFlushScheduled = false
  private var pinIndexFlushQueued = false
  private val pinIndexFlushLock = Any()
  private val pinIndexValidationQueued = AtomicBoolean(false)
  private val pinIndexFullValidationRequested = AtomicBoolean(false)
  private val pinIndexActiveValidationRequested = AtomicBoolean(false)
  @Volatile private var pinIndexValidationDone = false
  private val activePinTrackIds = OfflineActiveTracker(ACTIVE_VALIDATION_ENTRY_LIMIT)
  private val activeCoverNames = OfflineActiveTracker(ACTIVE_VALIDATION_ENTRY_LIMIT)
  private val activeValidationStartedAtMs = AtomicLong(0L)
  private val activeValidationDeferred = AtomicBoolean(false)
  private val rollingAudioCursor = AtomicInteger(0)
  private val rollingCoverCursor = AtomicInteger(0)
  private val coverNamesGeneration = AtomicLong(0L)
  private val coverBaseNamesLock = Any()
  private var coverBaseNames: MutableSet<String>? = null
  private val localAudioUriCache = ConcurrentHashMap<String, String>()
  private val offlineUnindexedFlagLock = Any()
  @Volatile private var offlineHasUnindexedAudio = false
  @Volatile private var offlineUnindexedFlagReady = false
  private val pinStateLock = Any()
  private val clearOfflineEpoch = AtomicLong(0L)
  private val pinAttemptGen = HashMap<String, Long>()
  private val activePinCalls = HashMap<String, Call>()

  private val baseDownloadHttp = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(30, TimeUnit.SECONDS)
    .callTimeout(180, TimeUnit.SECONDS)
    .build()
  private val downloadHttp = baseDownloadHttp.newBuilder()
    .addInterceptor(RelayE2eeInterceptor(baseDownloadHttp) { context() })
    .build()

  init {
    activeInstanceRef = WeakReference(this)
    kvWriteExecutor.execute { runCatching { refreshUnindexedAudioFlag() } }
    pinIndexFlushScheduler.scheduleWithFixedDelay(
      { runCatching { scheduleActiveValidation(force = true) } },
      PIN_INDEX_ACTIVE_VALIDATION_PERIOD_MS,
      PIN_INDEX_ACTIVE_VALIDATION_PERIOD_MS,
      TimeUnit.MILLISECONDS,
    )
  }

  private fun context(): Context =
    appContext ?: AndroidHost.context.applicationContext.also { appContext = it }

  private fun prefs() =
    context().getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)

  private fun offlineDir(): File =
    offlineDirCache ?: File(context().filesDir, "offline_audio").also {
      offlineDirCache = it
    }

  private fun offlineCoversDir(): File =
    offlineCoversDirCache ?: File(context().filesDir, "offline_covers").also {
      offlineCoversDirCache = it
    }

  private fun offlineLyricsDir(): File =
    offlineLyricsDirCache ?: File(context().filesDir, "offline_lyrics").also {
      offlineLyricsDirCache = it
    }

  private fun localCoversDir(): File =
    localCoversDirCache ?: File(context().cacheDir, "local_covers").also {
      localCoversDirCache = it
    }

  private fun coverCacheDir(): File =
    coverCacheDirCache ?: File(context().cacheDir, "cover_bytes").also {
      coverCacheDirCache = it
    }

  private fun ensureDir(dir: File): File = dir.also { if (!it.isDirectory) it.mkdirs() }

  private fun ensureOfflineDir(): File = ensureDir(offlineDir())

  private fun ensureOfflineCoversDir(): File = ensureDir(offlineCoversDir())

  private fun ensureOfflineLyricsDir(): File = ensureDir(offlineLyricsDir())

  private fun writeFileAtomically(target: File, write: (File) -> Unit): Boolean {
    val dir = target.parentFile ?: return false
    val tmp = File(dir, "${target.name}.${System.nanoTime()}.part")
    return try {
      write(tmp)
      if (tmp.renameTo(target)) {
        true
      } else {
        Log.e(TAG, "Atomic write failed for ${target.name}")
        false
      }
    } catch (e: IOException) {
      Log.e(TAG, "Atomic write failed for ${target.name}", e)
      false
    } catch (e: SecurityException) {
      Log.e(TAG, "Atomic write failed for ${target.name}", e)
      false
    } finally {
      if (tmp.exists()) tmp.delete()
    }
  }

  private fun hashedBaseName(trackId: String): String = nitroHashedBaseName(trackId)

  private fun hashedFileName(trackId: String): String = "${hashedBaseName(trackId)}.audio"

  @Synchronized
  private fun readPinIndex(): MutableMap<String, String> {
    cachedPinIndex?.let { return it }
    val loaded = loadPinIndexForInstance(context())
    pinIndexLoadedByInstance.set(true)
    cachedPinIndex = loaded.index
    pinIndexValidationDone = false
    if (loaded.needsBlobMigration || loaded.needsCompactWrite) {
      markPinIndexDirtyLocked()
    }
    return loaded.index
  }

  private fun loadPinIndexForInstance(ctx: Context): OfflinePinIndexLoad {
    // Legacy JSON parsing only runs on the warmup thread; wait for that result when a
    // warmup is in flight instead of parsing legacy data on the caller's thread.
    currentPinIndexPrewarmFuture()?.let { future ->
      return runCatching { future.get() }.getOrElse { emptyPinIndexLoad() }
    }
    OfflinePinIndex.readCompactSidecar(pinIndexCompactFile(ctx))?.let { compact ->
      return OfflinePinIndexLoad(
        compact,
        needsBlobMigration = false,
        needsCompactWrite = false,
        fromCompact = true,
      )
    }
    val future = startPinIndexPrewarm(ctx)
    return runCatching { future.get() }.getOrElse { emptyPinIndexLoad() }
  }

  private fun markPinIndexDirtyLocked() {
    pinIndexGeneration.incrementAndGet()
    pinIndexDirty = true
    if (!pinIndexFlushScheduled && !pinIndexFlushQueued) {
      pinIndexFlushScheduled = true
      pinIndexFlushScheduler.schedule(
        {
          val shouldQueue = synchronized(this) {
            pinIndexFlushScheduled = false
            if (pinIndexDirty && !pinIndexFlushQueued) {
              pinIndexFlushQueued = true
              true
            } else {
              false
            }
          }
          if (shouldQueue) {
            kvWriteExecutor.execute { performPinIndexFlush() }
          }
        },
        PIN_INDEX_FLUSH_DEBOUNCE_MS,
        TimeUnit.MILLISECONDS,
      )
    }
  }

  private fun enqueuePinIndexFlushLocked() {
    if (pinIndexFlushQueued) return
    pinIndexFlushQueued = true
    kvWriteExecutor.execute { performPinIndexFlush() }
  }

  private fun performPinIndexFlush() {
    synchronized(pinIndexFlushLock) {
      val snapshot: Map<String, String>
      val gen: Long
      synchronized(this) {
        val index = cachedPinIndex
        if (index == null || !pinIndexDirty) {
          pinIndexFlushQueued = false
          return
        }
        gen = pinIndexGeneration.get()
        snapshot = HashMap(index)
        pinIndexDirty = false
        pinIndexFlushQueued = false
      }
      val ctx = context()
      val obj = JSONObject()
      for ((k, v) in snapshot) obj.put(k, v)
      val payload = obj.toString()
      val compactPayload = OfflinePinIndex.encodeCompactIndex(snapshot)
      if (pinIndexGeneration.get() != gen) {
        synchronized(this) {
          if (pinIndexDirty) enqueuePinIndexFlushLocked()
        }
        return
      }
      val compactTarget = pinIndexCompactFile(ctx)
      val compactWritten = writeFileAtomically(compactTarget) { it.writeText(compactPayload, Charsets.UTF_8) }
      if (!compactWritten) {
        runCatching { compactTarget.delete() }
      }
      val target = kvBlobFile(ctx, KEY_PIN_INDEX)
      if (writeFileAtomically(target) { it.writeText(payload, Charsets.UTF_8) }) {
        val p = prefs()
        if (p.contains(KEY_PIN_INDEX)) {
          p.edit().remove(KEY_PIN_INDEX).apply()
        }
      }
      synchronized(this) {
        if (pinIndexDirty) enqueuePinIndexFlushLocked()
      }
    }
  }

  private fun flushPinIndexNow() {
    performPinIndexFlush()
  }

  @Synchronized
  private fun <T> updatePinIndex(mutate: (MutableMap<String, String>) -> T): T {
    val index = readPinIndex()
    val result = mutate(index)
    markPinIndexDirtyLocked()
    return result
  }

  private fun arrayBufferToBytes(buf: ArrayBuffer): ByteArray {
    val len = buf.size
    if (len <= 0) return ByteArray(0)
    val bb = buf.getBuffer(false)
    val out = ByteArray(len)
    bb.get(out)
    return out
  }

  override fun randomBytes(length: Double): ArrayBuffer {
    val bytes = ByteArray(length.toInt().coerceAtLeast(0))
    random.nextBytes(bytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun aesGcmEncrypt(
    key: ArrayBuffer,
    nonce: ArrayBuffer,
    plaintext: ArrayBuffer,
    aad: ArrayBuffer,
  ): ArrayBuffer {
    val keyBytes = arrayBufferToBytes(key)
    val nonceBytes = arrayBufferToBytes(nonce)
    val plainBytes = arrayBufferToBytes(plaintext)
    val aadBytes = arrayBufferToBytes(aad)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(
      Cipher.ENCRYPT_MODE,
      SecretKeySpec(keyBytes, "AES"),
      GCMParameterSpec(128, nonceBytes),
    )
    if (aadBytes.isNotEmpty()) cipher.updateAAD(aadBytes)
    val sealed = cipher.doFinal(plainBytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(sealed))
  }

  override fun aesGcmDecrypt(
    key: ArrayBuffer,
    nonce: ArrayBuffer,
    ciphertextWithTag: ArrayBuffer,
    aad: ArrayBuffer,
  ): ArrayBuffer {
    val keyBytes = arrayBufferToBytes(key)
    val nonceBytes = arrayBufferToBytes(nonce)
    val cipherBytes = arrayBufferToBytes(ciphertextWithTag)
    val aadBytes = arrayBufferToBytes(aad)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(
      Cipher.DECRYPT_MODE,
      SecretKeySpec(keyBytes, "AES"),
      GCMParameterSpec(128, nonceBytes),
    )
    if (aadBytes.isNotEmpty()) cipher.updateAAD(aadBytes)
    val plain = cipher.doFinal(cipherBytes)
    return ArrayBuffer.copy(ByteBuffer.wrap(plain))
  }

  private fun nextKvBlobWriteGen(key: String): Long =
    kvBlobWriteGen.merge(key, 1L) { prev, _ -> prev + 1L } ?: 1L

  private fun enqueueKvBlobWrite(ctx: Context, key: String, value: String) {
    val gen: Long
    val trackPending = value.length > KV_BLOB_CACHE_MAX_CHARS
    synchronized(kvBlobStateLock) {
      gen = nextKvBlobWriteGen(key)
      kvBlobKeys.add(key)
      if (trackPending) {
        kvPendingOversizedWrites[key] = gen to value
      } else {
        kvPendingOversizedWrites.remove(key)
      }
    }
    kvWriteExecutor.execute {
      if (kvBlobWriteGen[key] != gen) {
        if (trackPending) {
          kvPendingOversizedWrites.computeIfPresent(key) { _, cur ->
            if (cur.first == gen) null else cur
          }
        }
        return@execute
      }
      val target = kvBlobFile(ctx, key)
      val wrote = writeFileAtomically(target) { it.writeText(value, Charsets.UTF_8) }
      synchronized(kvBlobStateLock) {
        if (wrote && kvBlobWriteGen[key] == gen) {
          val p = ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
          if (p.contains(key)) {
            p.edit().remove(key).apply()
          }
        }
        if (trackPending) {
          kvPendingOversizedWrites.computeIfPresent(key) { _, cur ->
            if (cur.first == gen) null else cur
          }
        }
      }
    }
  }

  private fun enqueueKvBlobDelete(ctx: Context, key: String) {
    val gen: Long
    synchronized(kvBlobStateLock) {
      gen = nextKvBlobWriteGen(key)
      kvPendingOversizedWrites.remove(key)
      kvBlobKeys.remove(key)
    }
    kvWriteExecutor.execute {
      if (kvBlobWriteGen[key] != gen) return@execute
      runCatching { kvBlobFile(ctx, key).delete() }
    }
  }

  private fun kvKeyMayHaveBlob(ctx: Context, key: String, cached: String?): Boolean =
    kvBlobKeys.remove(key) ||
      kvPendingOversizedWrites.containsKey(key) ||
      cached === KV_OVERSIZED ||
      (cached == null && kvBlobFile(ctx, key).isFile)

  override fun getItem(key: String): String? {
    val ctx = context()
    if (key == KEY_CONNECTION) {
      migrateLegacyComposeSessionIfNeeded(ctx)
    }
    if (
      key == KEY_PIN_REVISIONS ||
      key == KEY_OFFLINE_POLICY ||
      key == KEY_POLICY_PINS ||
      key == KEY_APPEARANCE ||
      key == KEY_CELLULAR_LOSSLESS
    ) {
      migrateLegacyComposeOfflineIfNeeded(ctx)
    }
    val p = prefs()
    val value = readKvItemRaw(ctx, key, p)
    if (kvBlobCache.containsKey(key)) return value
    if (value != null && value.length >= KV_BLOB_THRESHOLD) {
      kvBlobCache[key] = if (value.length <= KV_BLOB_CACHE_MAX_CHARS) value else KV_OVERSIZED
      enqueueKvBlobWrite(ctx, key, value)
      return value
    }
    kvBlobCache[key] = KV_ABSENT
    return value
  }

  override fun setItem(key: String, value: String) {
    val ctx = context()
    if (value.length >= KV_BLOB_THRESHOLD) {
      kvBlobCache[key] = if (value.length <= KV_BLOB_CACHE_MAX_CHARS) value else KV_OVERSIZED
      enqueueKvBlobWrite(ctx, key, value)
      return
    }
    synchronized(kvBlobStateLock) {
      val cached = kvBlobCache[key]
      val mayHaveBlob = kvKeyMayHaveBlob(ctx, key, cached)
      kvBlobCache[key] = KV_ABSENT
      if (mayHaveBlob) enqueueKvBlobDelete(ctx, key)
      prefs().edit().putString(key, value).apply()
    }
  }

  override fun removeItem(key: String) {
    val ctx = context()
    synchronized(kvBlobStateLock) {
      val cached = kvBlobCache[key]
      val mayHaveBlob = kvKeyMayHaveBlob(ctx, key, cached)
      kvBlobCache[key] = KV_ABSENT
      if (mayHaveBlob) enqueueKvBlobDelete(ctx, key)
      val p = prefs()
      if (p.contains(key)) {
        p.edit().remove(key).apply()
      }
    }
  }

  override fun listPinnedTrackIds(): Array<String> {
    migrateLegacyComposeOfflineIfNeeded(context())
    val ids = synchronized(this) {
      OfflinePinIndex.pinnedTrackIds(readPinIndex())
    }
    scheduleFullValidation(force = true)
    return ids.toTypedArray()
  }

  private fun isPresentFile(dir: File, fileName: String): Boolean {
    val file = File(dir, fileName)
    return file.isFile && file.length() > 0L
  }

  private fun recordActiveTrack(trackId: String) {
    activePinTrackIds.record(trackId)
  }

  private fun recordActiveCover(fileName: String) {
    activeCoverNames.record(fileName)
  }

  private fun scheduleFullValidation(force: Boolean = false) {
    if (!force && pinIndexValidationDone) return
    pinIndexFullValidationRequested.set(true)
    enqueuePinIndexValidation()
  }

  private fun scheduleFullValidationIfNeeded() {
    if (!pinIndexValidationDone) scheduleFullValidation()
  }

  private fun onAppBecameVisible() {
    scheduleFullValidationIfNeeded()
    scheduleActiveValidation(force = true)
  }

  private fun scheduleActiveValidation(force: Boolean = false) {
    if (!force) {
      val now = System.nanoTime() / 1_000_000L
      val delay = OfflinePinIndex.activeValidationDelayMs(
        now,
        activeValidationStartedAtMs.get(),
        PIN_INDEX_ACTIVE_VALIDATION_MIN_INTERVAL_MS,
      )
      if (delay > 0L) {
        scheduleDeferredActiveValidation(delay)
        return
      }
    }
    pinIndexActiveValidationRequested.set(true)
    enqueuePinIndexValidation()
  }

  private fun scheduleDeferredActiveValidation(delayMs: Long) {
    if (!activeValidationDeferred.compareAndSet(false, true)) return
    pinIndexFlushScheduler.schedule(
      {
        activeValidationDeferred.set(false)
        runCatching { scheduleActiveValidation(force = false) }
      },
      delayMs,
      TimeUnit.MILLISECONDS,
    )
  }

  private fun enqueuePinIndexValidation() {
    if (!pinIndexValidationQueued.compareAndSet(false, true)) return
    kvWriteExecutor.execute {
      try {
        while (true) {
          val runFull = pinIndexFullValidationRequested.getAndSet(false)
          val runActive = if (runFull) {
            pinIndexActiveValidationRequested.set(false)
            false
          } else {
            pinIndexActiveValidationRequested.getAndSet(false)
          }
          if (!runFull && !runActive) break
          activeValidationStartedAtMs.set(System.nanoTime() / 1_000_000L)
          if (runFull) {
            validateWithRetries { validatePinIndexOnDisk() }
            pinIndexValidationDone = true
          } else {
            validateWithRetries { validateActiveOfflineEntriesOnDisk() }
          }
        }
      } finally {
        pinIndexValidationQueued.set(false)
        if (pinIndexFullValidationRequested.get() || pinIndexActiveValidationRequested.get()) {
          enqueuePinIndexValidation()
        }
      }
    }
  }

  private fun validateWithRetries(validate: () -> Boolean): Boolean {
    repeat(PIN_INDEX_VALIDATION_MAX_ATTEMPTS) {
      if (validate()) return true
    }
    return false
  }

  /**
   * Validates all pin index entries and cached cover names against disk without holding a lock
   * across file stats. Returns false when the pin index mutated concurrently and the caller
   * should retry against the new snapshot.
   */
  private fun validatePinIndexOnDisk(): Boolean {
    val audioDir = offlineDir()
    val (snapshot, gen) = synchronized(this) {
      val index = cachedPinIndex
      (if (index == null) null else HashMap(index)) to pinIndexGeneration.get()
    }
    val staleEntries = if (snapshot != null) {
      OfflinePinIndex.staleEntries(snapshot) { fileName -> isPresentFile(audioDir, fileName) }
    } else {
      emptyList()
    }
    val coverDir = offlineCoversDir()
    val (coverSnapshot, coverGen) = synchronized(coverBaseNamesLock) {
      val names = coverBaseNames
      if (names == null) null to 0L else HashSet(names) to coverNamesGeneration.get()
    }
    val staleCovers = if (coverSnapshot != null) {
      OfflinePinIndex.staleCoverNames(coverSnapshot) { name -> isPresentFile(coverDir, name) }
    } else {
      emptyList()
    }

    var retry = false
    var removedIds: List<String> = emptyList()
    if (staleEntries.isNotEmpty()) {
      synchronized(this) {
        val index = cachedPinIndex
        if (index != null && pinIndexGeneration.get() == gen) {
          val removed = OfflinePinIndex.removeStaleEntries(index, staleEntries)
          if (removed.isNotEmpty()) {
            removedIds = removed
            markPinIndexDirtyLocked()
          }
        } else if (index != null) {
          retry = true
        }
      }
    }
    if (removedIds.isNotEmpty()) {
      for (trackId in removedIds) {
        localAudioUriCache.remove(trackId)
        activePinTrackIds.remove(trackId)
      }
    }
    var removedCovers: List<String> = emptyList()
    if (staleCovers.isNotEmpty() && coverSnapshot != null) {
      synchronized(coverBaseNamesLock) {
        val names = coverBaseNames
        if (names != null && coverNamesGeneration.get() == coverGen) {
          val staleSet = staleCovers.toSet()
          val removed = names.filter { it in staleSet }
          if (removed.isNotEmpty()) {
            names.removeAll(staleSet)
            coverNamesGeneration.incrementAndGet()
            removedCovers = removed
          }
        } else if (names != null) {
          retry = true
        }
      }
    }
    for (name in removedCovers) activeCoverNames.remove(name)
    return !retry
  }

  /**
   * Bounded revalidation of recently used audio/cover entries for visibility resume,
   * playback lookups, and periodic checks. Stats happen outside locks; generation and
   * removeIfUnchanged guards preserve concurrent pin changes.
   */
  private fun validateActiveOfflineEntriesOnDisk(): Boolean {
    val activeAudioIds = activePinTrackIds.snapshot()
    val activeCoverIds = activeCoverNames.snapshot()

    val audioDir = offlineDir()
    val audioPlan = synchronized(this) {
      val index = cachedPinIndex
      if (index == null || index.isEmpty()) {
        rollingAudioCursor.set(0)
        null to 0L
      } else {
        val slice = OfflinePinIndex.activeValidationSlice(
          index.keys.toList(),
          activeAudioIds,
          rollingAudioCursor.get(),
          PIN_INDEX_ROLLING_VALIDATION_LIMIT,
        )
        rollingAudioCursor.set(slice.nextCursor)
        val snapshot = LinkedHashMap<String, String>()
        for (trackId in slice.ids) index[trackId]?.let { snapshot[trackId] = it }
        (if (snapshot.isEmpty()) null else snapshot) to pinIndexGeneration.get()
      }
    }
    val audioSnapshot = audioPlan.first
    val gen = audioPlan.second
    val staleAudio = if (audioSnapshot != null) {
      OfflinePinIndex.staleEntries(audioSnapshot) { fileName -> isPresentFile(audioDir, fileName) }
    } else {
      emptyList()
    }

    val coverDir = offlineCoversDir()
    val coverPlan = synchronized(coverBaseNamesLock) {
      val names = coverBaseNames
      if (names == null || names.isEmpty()) {
        rollingCoverCursor.set(0)
        null to 0L
      } else {
        val slice = OfflinePinIndex.activeValidationSlice(
          names.toList(),
          activeCoverIds,
          rollingCoverCursor.get(),
          PIN_INDEX_ROLLING_VALIDATION_LIMIT,
        )
        rollingCoverCursor.set(slice.nextCursor)
        val snapshot = HashSet<String>()
        for (name in slice.ids) if (names.contains(name)) snapshot.add(name)
        (if (snapshot.isEmpty()) null else snapshot) to coverNamesGeneration.get()
      }
    }
    val coverSnapshot = coverPlan.first
    val coverGen = coverPlan.second
    val staleCovers = if (coverSnapshot != null) {
      OfflinePinIndex.staleCoverNames(coverSnapshot) { name -> isPresentFile(coverDir, name) }
    } else {
      emptyList()
    }

    var retry = false
    var removedIds: List<String> = emptyList()
    if (staleAudio.isNotEmpty()) {
      synchronized(this) {
        val index = cachedPinIndex
        if (index != null && pinIndexGeneration.get() == gen) {
          val removed = OfflinePinIndex.removeStaleEntries(index, staleAudio)
          if (removed.isNotEmpty()) {
            removedIds = removed
            markPinIndexDirtyLocked()
          }
        } else if (index != null) {
          retry = true
        }
      }
    }
    if (removedIds.isNotEmpty()) {
      for (trackId in removedIds) {
        localAudioUriCache.remove(trackId)
        activePinTrackIds.remove(trackId)
      }
    }
    var removedCovers: List<String> = emptyList()
    if (staleCovers.isNotEmpty() && coverSnapshot != null) {
      synchronized(coverBaseNamesLock) {
        val names = coverBaseNames
        if (names != null && coverNamesGeneration.get() == coverGen) {
          val staleSet = staleCovers.toSet()
          val removed = names.filter { it in staleSet }
          if (removed.isNotEmpty()) {
            names.removeAll(staleSet)
            coverNamesGeneration.incrementAndGet()
            removedCovers = removed
          }
        } else if (names != null) {
          retry = true
        }
      }
    }
    for (name in removedCovers) activeCoverNames.remove(name)
    return !retry
  }

  private fun computeUnindexedAudioFlag(): Boolean {
    val dir = offlineDir()
    if (!dir.isDirectory) return false
    val indexedNames = synchronized(this) {
      val index = readPinIndex()
      if (index.isEmpty()) null else HashSet(index.values)
    }
    val files = dir.listFiles() ?: return false
    for (file in files) {
      if (!file.isFile || !file.name.endsWith(".audio")) continue
      if (indexedNames == null || !indexedNames.contains(file.name)) return true
    }
    return false
  }

  private fun refreshUnindexedAudioFlag() {
    synchronized(offlineUnindexedFlagLock) {
      offlineHasUnindexedAudio = computeUnindexedAudioFlag()
      offlineUnindexedFlagReady = true
    }
  }

  private fun invalidateUnindexedAudioFlag() {
    synchronized(offlineUnindexedFlagLock) {
      offlineUnindexedFlagReady = false
    }
  }

  private fun ensureUnindexedAudioFlag() {
    if (offlineUnindexedFlagReady) return
    synchronized(offlineUnindexedFlagLock) {
      if (offlineUnindexedFlagReady) return
      offlineHasUnindexedAudio = computeUnindexedAudioFlag()
      offlineUnindexedFlagReady = true
    }
  }

  private fun cacheLocalAudioUri(trackId: String, value: String) {
    if (localAudioUriCache.size >= LOCAL_AUDIO_URI_CACHE_LIMIT && !localAudioUriCache.containsKey(trackId)) {
      localAudioUriCache.clear()
    }
    localAudioUriCache[trackId] = value
  }

  private fun invalidateOfflineAudioCaches() {
    localAudioUriCache.clear()
    synchronized(offlineUnindexedFlagLock) {
      offlineUnindexedFlagReady = false
    }
    kvWriteExecutor.execute { runCatching { refreshUnindexedAudioFlag() } }
  }

  override fun getLocalAudioUri(trackId: String): String? {
    val cached = localAudioUriCache[trackId]
    if (cached != null) {
      if (cached == LOCAL_AUDIO_URI_ABSENT) return null
      recordActiveTrack(trackId)
      scheduleActiveValidation()
      return cached
    }
    val indexedName = synchronized(this) { readPinIndex()[trackId] }
    if (indexedName != null) {
      val uri = OfflinePinIndex.fileUri(offlineDir(), indexedName)
      cacheLocalAudioUri(trackId, uri)
      recordActiveTrack(trackId)
      scheduleFullValidationIfNeeded()
      scheduleActiveValidation()
      return uri
    }
    ensureUnindexedAudioFlag()
    if (!offlineHasUnindexedAudio) {
      cacheLocalAudioUri(trackId, LOCAL_AUDIO_URI_ABSENT)
      return null
    }
    val fileName = hashedFileName(trackId)
    val file = File(offlineDir(), fileName)
    val uri = if (file.isFile && file.length() > 0L) {
      OfflinePinIndex.fileUri(offlineDir(), fileName)
    } else {
      null
    }
    cacheLocalAudioUri(trackId, uri ?: LOCAL_AUDIO_URI_ABSENT)
    return uri
  }

  override fun pinTrack(trackId: String, url: String, authHeader: String): Promise<String> =
    Promise.parallel(downloadExecutor) {
      localAudioUriCache.remove(trackId)
      val dir = ensureOfflineDir()
      val fileName = hashedFileName(trackId)
      val target = File(dir, fileName)
      val tmp = File(dir, "$fileName.${random.nextLong().toULong().toString(16)}.part")
      val reqBuilder = Request.Builder().url(url)
      if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
      val call = downloadHttp.newCall(reqBuilder.build())
      val epoch: Long
      val attemptGen: Long
      val previousCall: Call?
      synchronized(pinStateLock) {
        epoch = clearOfflineEpoch.get()
        attemptGen = (pinAttemptGen[trackId] ?: 0L) + 1L
        pinAttemptGen[trackId] = attemptGen
        previousCall = activePinCalls.put(trackId, call)
      }
      previousCall?.cancel()
      try {
        call.execute().use { res ->
          if (!res.isSuccessful) throw RuntimeException("Download failed (${res.code})")
          val body = res.body ?: throw RuntimeException("Empty download body")
          val expectedLength = res.header("Content-Length")?.toLongOrNull()
          val written = body.byteStream().use { input ->
            tmp.outputStream().use { output -> input.copyTo(output) }
          }
          if (written <= 0L) throw RuntimeException("Empty download body")
          if (expectedLength != null && expectedLength > 0L && written != expectedLength) {
            throw RuntimeException("Incomplete download ($written/$expectedLength bytes)")
          }
        }
        synchronized(pinStateLock) {
          if (clearOfflineEpoch.get() != epoch || pinAttemptGen[trackId] != attemptGen) {
            throw RuntimeException("Offline download cancelled")
          }
          // POSIX rename atomically replaces target without leaving a missing-file gap.
          if (!tmp.renameTo(target)) throw RuntimeException("Could not save offline track")
          updatePinIndex { index ->
            index[trackId] = fileName
          }
        }
        localAudioUriCache.remove(trackId)
        activePinTrackIds.remove(trackId)
        invalidateUnindexedAudioFlag()
        "file://${target.absolutePath}"
      } finally {
        synchronized(pinStateLock) {
          if (activePinCalls[trackId] === call) activePinCalls.remove(trackId)
        }
        if (tmp.exists()) tmp.delete()
      }
    }

  override fun unpinTrack(trackId: String): Promise<Unit> =
    Promise.parallel {
      val cancelledCall = synchronized(pinStateLock) {
        pinAttemptGen[trackId] = (pinAttemptGen[trackId] ?: 0L) + 1L
        activePinCalls.remove(trackId)
      }
      cancelledCall?.cancel()
      localAudioUriCache.remove(trackId)
      val fileName = updatePinIndex { index ->
        index.remove(trackId) ?: hashedFileName(trackId)
      }
      val file = File(offlineDir(), fileName)
      if (file.exists()) file.delete()
      localAudioUriCache.remove(trackId)
      activePinTrackIds.remove(trackId)
      val base = hashedBaseName(trackId)
      val coverName = "$base.cover"
      File(offlineCoversDir(), coverName).delete()
      removeCoverName(coverName)
      activeCoverNames.remove(coverName)
      File(offlineCoversDir(), "$base.cover.url").delete()
      File(offlineLyricsDir(), "$base.json").delete()
      invalidateUnindexedAudioFlag()
    }

  override fun clearOfflineFiles(): Promise<Unit> =
    Promise.parallel {
      val callsToCancel = synchronized(pinStateLock) {
        clearOfflineEpoch.incrementAndGet()
        pinAttemptGen.clear()
        val copy = activePinCalls.values.toList()
        activePinCalls.clear()
        copy
      }
      for (call in callsToCancel) call.cancel()
      synchronized(this) {
        readPinIndex().clear()
        markPinIndexDirtyLocked()
      }
      flushPinIndexNow()
      ensureOfflineDir().listFiles()?.forEach { it.delete() }
      ensureOfflineCoversDir().listFiles()?.forEach { it.delete() }
      clearCoverNames()
      activePinTrackIds.clear()
      activeCoverNames.clear()
      rollingAudioCursor.set(0)
      rollingCoverCursor.set(0)
      ensureOfflineLyricsDir().listFiles()?.forEach { it.delete() }
      invalidateOfflineAudioCaches()
    }

  private fun coverNames(): MutableSet<String> {
    coverBaseNames?.let { return it }
    synchronized(coverBaseNamesLock) {
      coverBaseNames?.let { return it }
      val loaded = ConcurrentHashMap.newKeySet<String>()
      offlineCoversDir().list()?.forEach { name ->
        if (name.endsWith(".cover")) loaded.add(name)
      }
      coverBaseNames = loaded
      coverNamesGeneration.incrementAndGet()
      return loaded
    }
  }

  private fun addCoverName(fileName: String) {
    synchronized(coverBaseNamesLock) {
      val names = coverBaseNames
      if (names != null && names.add(fileName)) {
        coverNamesGeneration.incrementAndGet()
      }
    }
  }

  private fun removeCoverName(fileName: String) {
    synchronized(coverBaseNamesLock) {
      val names = coverBaseNames
      if (names != null && names.remove(fileName)) {
        coverNamesGeneration.incrementAndGet()
      }
    }
  }

  private fun clearCoverNames() {
    synchronized(coverBaseNamesLock) {
      val names = coverBaseNames
      if (names != null && names.isNotEmpty()) {
        names.clear()
        coverNamesGeneration.incrementAndGet()
      }
    }
  }

  override fun getLocalCoverUri(trackId: String): String? {
    val base = hashedBaseName(trackId)
    val uri = OfflinePinIndex.coverUri(
      coverNames(),
      base,
      offlineCoversDir(),
    ) ?: return null
    recordActiveCover(OfflinePinIndex.coverFileName(base))
    scheduleFullValidationIfNeeded()
    scheduleActiveValidation()
    return uri
  }

  override fun pinCover(trackId: String, url: String, authHeader: String): Promise<String> =
    Promise.parallel(downloadExecutor) {
      if (url.isBlank()) return@parallel ""
      val dir = ensureOfflineCoversDir()
      val base = hashedBaseName(trackId)
      val coverName = "$base.cover"
      val target = File(dir, coverName)
      val urlMarker = File(dir, "$base.cover.url")
      val existingUri = if (target.isFile && target.length() > 0L) "file://${target.absolutePath}" else ""
      if (existingUri.isNotEmpty()) addCoverName(coverName)
      if (existingUri.isNotEmpty() && runCatching { urlMarker.readText(Charsets.UTF_8) }.getOrNull() == url) {
        return@parallel existingUri
      }
      val tmp = File(dir, "$base.${random.nextLong().toULong().toString(16)}.cover.part")
      try {
        val reqBuilder = Request.Builder().url(url)
        if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
        http.newCall(reqBuilder.build()).execute().use { res ->
          if (!res.isSuccessful) return@parallel existingUri
          val body = res.body ?: return@parallel existingUri
          val written = body.byteStream().use { input ->
            tmp.outputStream().use { output -> input.copyTo(output) }
          }
          if (written <= 0L) return@parallel existingUri
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) return@parallel existingUri
        addCoverName(coverName)
        runCatching { urlMarker.writeText(url, Charsets.UTF_8) }
        "file://${target.absolutePath}"
      } finally {
        if (tmp.exists()) tmp.delete()
      }
    }

  override fun readLocalCover(uri: String): Promise<ArrayBuffer> =
    Promise.parallel {
      val path = if (uri.startsWith("file://")) Uri.parse(uri).path else uri
      val file = if (path != null) File(path).canonicalFile else throw RuntimeException("Invalid cover path")
      val offlineAllowed = offlineCoversDir().canonicalFile
      val localAllowed = localCoversDir().canonicalFile
      val inOfflineCoversDir = file.path.startsWith(offlineAllowed.path + File.separator)
      val inAllowedDir =
        inOfflineCoversDir || file.path.startsWith(localAllowed.path + File.separator)
      if (!inAllowedDir || !file.isFile || file.length() <= 0L) {
        if (inOfflineCoversDir && file.name.endsWith(".cover")) {
          removeCoverName(file.name)
          activeCoverNames.remove(file.name)
          scheduleActiveValidation(force = true)
        }
        throw RuntimeException("Local cover not found")
      }
      ArrayBuffer.copy(ByteBuffer.wrap(file.readBytes()))
    }

  override fun getLocalLyrics(trackId: String): String? {
    val file = File(offlineLyricsDir(), "${hashedBaseName(trackId)}.json")
    if (!file.isFile || file.length() == 0L) return null
    return runCatching { file.readText(Charsets.UTF_8) }.getOrNull()
  }

  override fun saveLocalLyrics(trackId: String, json: String) {
    val dir = ensureOfflineLyricsDir()
    val base = hashedBaseName(trackId)
    val target = File(dir, "$base.json")
    writeFileAtomically(target) { it.writeText(json, Charsets.UTF_8) }
  }

  override fun isNetworkMetered(): Boolean {
    val cm = context().getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      ?: return false
    return runCatching { cm.isActiveNetworkMetered }.getOrDefault(false)
  }

  private class CoverCacheEntry(
    val file: File,
    val size: Long,
    val lastModifiedMs: Long,
  )

  private fun writeCoverCacheFile(target: File, bytes: ByteArray) {
    ensureDir(coverCacheDir())
    val written = writeFileAtomically(target) { it.writeBytes(bytes) }
    if (written) {
      synchronized(coverCacheLock) {
        val tracked = coverCacheBytes.get()
        if (tracked >= 0L) {
          coverCacheBytes.set(tracked + bytes.size.toLong())
        }
      }
    }
    if (coverCacheWrites.incrementAndGet() % 32 == 0) {
      val tracked = coverCacheBytes.get()
      if (tracked < 0L || tracked > COVER_CACHE_MAX_BYTES) {
        val cacheDir = coverCacheDir()
        kvWriteExecutor.execute { trimCoverCache(cacheDir) }
      }
    }
  }

  private fun trimCoverCache(cacheDir: File) {
    val tracked = coverCacheBytes.get()
    if (tracked >= 0L && tracked <= COVER_CACHE_MAX_BYTES) return
    synchronized(coverCacheLock) {
      val current = coverCacheBytes.get()
      if (current >= 0L && current <= COVER_CACHE_MAX_BYTES) return
      val files = cacheDir.listFiles { f -> f.isFile && f.name.endsWith(".img") }
      if (files == null) {
        coverCacheBytes.set(0L)
        return
      }
      val entries = ArrayList<CoverCacheEntry>(files.size)
      var total = 0L
      for (f in files) {
        val size = f.length()
        val modified = f.lastModified()
        entries.add(CoverCacheEntry(f, size, modified))
        total += size
      }
      if (total <= COVER_CACHE_MAX_BYTES) {
        coverCacheBytes.set(total)
        return
      }
      entries.sortBy { it.lastModifiedMs }
      for (entry in entries) {
        if (total <= COVER_CACHE_TRIM_TARGET_BYTES) break
        if (entry.file.delete()) {
          total -= entry.size
        }
      }
      coverCacheBytes.set(total)
    }
  }

  private fun loadImageBytes(url: String, authHeader: String): ByteArray? {
    if (url.isBlank()) return null
    if (url.startsWith("file://")) {
      val path = Uri.parse(url).path ?: return null
      val file = File(path)
      return if (file.isFile && file.length() > 0L) runCatching { file.readBytes() }.getOrNull() else null
    }
    val cacheFile = File(coverCacheDir(), "${hashedBaseName(url)}.img")
    if (cacheFile.isFile && cacheFile.length() > 0L) {
      val cachedBytes = runCatching { cacheFile.readBytes() }.getOrNull()
      if (cachedBytes != null && cachedBytes.isNotEmpty()) {
        val now = System.currentTimeMillis()
        if (now - cacheFile.lastModified() > 60_000L) {
          runCatching { cacheFile.setLastModified(now) }
        }
        return cachedBytes
      }
    }
    val created = CompletableFuture<ByteArray?>()
    val existing = inFlightCoverLoads.putIfAbsent(url, created)
    if (existing != null) {
      return runCatching { existing.get() }.getOrNull()
    }
    return try {
      val reqBuilder = Request.Builder()
        .url(url)
        .header("Accept", IMAGE_ACCEPT_HEADER)
      if (authHeader.isNotBlank()) reqBuilder.header("Authorization", authHeader)
      val bytes = runCatching {
        http.newCall(reqBuilder.build()).execute().use { res ->
          if (res.isSuccessful) res.body?.bytes()?.takeIf { it.isNotEmpty() } else null
        }
      }.getOrNull()
      if (bytes != null && bytes.size <= MAX_CACHED_COVER_BYTES) {
        writeCoverCacheFile(cacheFile, bytes)
      }
      created.complete(bytes)
      bytes
    } catch (_: Throwable) {
      created.complete(null)
      null
    } finally {
      inFlightCoverLoads.remove(url, created)
    }
  }

  override fun fetchCoverBytes(url: String, authHeader: String): Promise<ArrayBuffer> =
    Promise.parallel(artworkExecutor) {
      val bytes = loadImageBytes(url, authHeader)
        ?: throw RuntimeException("Image request failed")
      ArrayBuffer.copy(ByteBuffer.wrap(bytes))
    }

  override fun extractImageHue(url: String, authHeader: String): Promise<Double> =
    Promise.parallel(artworkExecutor) {
      val bytes =
        loadImageBytes(url, authHeader) ?: return@parallel ArtworkHueExtractor.HUE_UNAVAILABLE
      val decodeOpts = sampledDecodeOptions(bytes)

      var bmp: Bitmap? = null
      var scaled: Bitmap? = null
      try {
        bmp =
          BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
            ?: return@parallel ArtworkHueExtractor.HUE_UNAVAILABLE
        scaled = Bitmap.createScaledBitmap(bmp, 32, 32, true)
        val pixels = IntArray(scaled.width * scaled.height)
        scaled.getPixels(pixels, 0, scaled.width, 0, 0, scaled.width, scaled.height)
        ArtworkHueExtractor.extractDominantHue(pixels)
      } finally {
        if (scaled != null && scaled !== bmp) scaled.recycle()
        bmp?.recycle()
      }
    }

  override fun renderGeneratedCover(
    album: String,
    artist: String,
    title: String,
    sizePx: Double,
  ): Promise<ArrayBuffer> =
    Promise.parallel(artworkExecutor) {
      val bytes = GraceArtworkRenderer.renderGeneratedCoverWebp(album, artist, title, sizePx.toInt())
      ArrayBuffer.copy(ByteBuffer.wrap(bytes))
    }

  override fun renderBrandMark(sizePx: Double): ArrayBuffer {
    val bytes = GraceArtworkRenderer.renderBrandMarkPng(sizePx.toInt())
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun renderBlurredCover(
    url: String,
    authHeader: String,
    album: String,
    artist: String,
    title: String,
  ): Promise<ArrayBuffer> =
    Promise.parallel(artworkExecutor) {
      var bmp: Bitmap? = null
      try {
        if (url.isNotBlank()) {
          val bytes = loadImageBytes(url, authHeader)
          if (bytes != null) {
            bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, sampledDecodeOptions(bytes))
          }
        }
        val source = bmp ?: GraceArtworkRenderer.renderGeneratedCoverBitmap(album, artist, title, 128)
        try {
          val blurred = GraceArtworkRenderer.blurBitmapToWebp(source)
          ArrayBuffer.copy(ByteBuffer.wrap(blurred))
        } finally {
          if (source !== bmp) source.recycle()
        }
      } finally {
        bmp?.recycle()
      }
    }

  override fun renderQrCode(content: String, sizePx: Double): ArrayBuffer {
    val bytes = GraceArtworkRenderer.renderQrCodePng(content, sizePx.toInt())
    return ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun setOpenUrlListener(listener: Callback<(url: String) -> Unit>?) {
    urlListener = listener
    if (listener != null) {
      val pending = pendingUrl
      if (pending != null) {
        pendingUrl = null
        listener.callAndForget(pending)
      }
    }
  }

  override fun setBackPressListener(listener: Callback<() -> Unit>?) {
    backPressListener = listener
  }

  override fun setAppVisibilityListener(listener: Callback<(visible: Boolean) -> Unit>?) {
    visibilityListener = listener
  }

  override fun getMediaVolume(): Double = readNormalizedMediaVolume(context())

  override fun setMediaVolumeListener(listener: Callback<(volume: Double) -> Unit>?) {
    updateMediaVolumeListener(context(), listener)
  }

  override fun isAppVisible(): Boolean = appVisible

  override fun exitApp() {
    currentActivityRef?.get()?.runOnUiThread {
      currentActivityRef?.get()?.moveTaskToBack(true)
    }
  }

  override fun openBrowser(url: String) {
    runCatching {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context().startActivity(intent)
    }
  }

  override fun getDeviceName(): String {
    val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
    val model = Build.MODEL?.trim().orEmpty()
    return if (model.startsWith(manufacturer, ignoreCase = true)) model else "$manufacturer $model".trim()
  }

  override fun setRelayConfigs(json: String) {
    RelayE2eeRegistry.setConfigsJson(json)
  }

  override fun captureSong() {
    val ctx = context()
    val launch = Intent()
      .setClassName(ctx.packageName, "me.c137.grace.RecognizeTileActivity")
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
    try {
      ctx.startActivity(launch)
    } catch (e: RuntimeException) {
      Log.e(TAG, "Failed to launch song recognition", e)
    }
  }

  override fun getInternalAudioCaptureStatus(): String =
    ProjectMediaPermissionManager.getStatusJson(context())

  override fun grantInternalAudioViaShizuku(): Promise<String> =
    ProjectMediaPermissionManager.grantViaShizuku(context())

  override fun openShizukuApp(): Boolean =
    ProjectMediaPermissionManager.openShizukuApp(context())

  override fun pickLocalAudioFolder(): Promise<String> {
    val activity = currentActivityRef?.get() ?: return Promise.resolved("")
    val promise = Promise<String>()
    synchronized(folderPickLock) {
      pendingFolderPick?.resolve("")
      pendingFolderPick = promise
    }
    activity.runOnUiThread {
      runCatching {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
          addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION,
          )
        }
        @Suppress("DEPRECATION")
        activity.startActivityForResult(intent, REQUEST_PICK_LOCAL_AUDIO_FOLDER)
      }.onFailure {
        resolvePendingFolderPick("")
      }
    }
    return promise
  }

  override fun listLocalAudioFolders(): Array<String> =
    readLocalAudioFolders(context()).toTypedArray()

  override fun removeLocalAudioFolder(treeUri: String) {
    val ctx = context()
    removeStoredLocalAudioFolder(ctx, treeUri)
    runCatching {
      ctx.contentResolver.releasePersistableUriPermission(
        Uri.parse(treeUri),
        Intent.FLAG_GRANT_READ_URI_PERMISSION,
      )
    }
  }

  private fun resolveAudioCodec(displayName: String, mimeType: String?): String? {
    val ext = displayName.substringAfterLast('.', "").lowercase()
    when (ext) {
      "flac" -> return "flac"
      "mp3" -> return "mp3"
      "m4a", "mp4", "aac" -> return "aac"
      "ogg", "opus" -> return "opus"
      "wav" -> return "wav"
    }
    return when (mimeType?.lowercase()) {
      "audio/flac", "audio/x-flac" -> "flac"
      "audio/mpeg", "audio/mp3" -> "mp3"
      "audio/mp4", "audio/aac", "audio/x-m4a", "audio/m4a" -> "aac"
      "audio/ogg", "audio/opus", "application/ogg" -> "opus"
      "audio/wav", "audio/x-wav", "audio/vnd.wave" -> "wav"
      else -> null
    }
  }

  private fun writeLocalCoverIfNeeded(trackId: String, artBytes: ByteArray?): String? {
    if (artBytes == null || artBytes.isEmpty()) return null
    val dir = ensureDir(localCoversDir())
    val target = File(dir, "$trackId.cover")
    if (target.isFile && target.length() > 0L) {
      return "file://${target.absolutePath}"
    }
    val tmp = File(dir, "$trackId.${random.nextLong().toULong().toString(16)}.cover.part")
    return try {
      tmp.writeBytes(artBytes)
      if (target.exists()) target.delete()
      if (tmp.renameTo(target) && target.isFile && target.length() > 0L) {
        "file://${target.absolutePath}"
      } else {
        null
      }
    } catch (_: Throwable) {
      null
    } finally {
      if (tmp.exists()) tmp.delete()
    }
  }

  private fun invalidLocalScanCacheMeta(): LocalScanCacheMeta =
    LocalScanCacheMeta(
      schemaVersion = -1,
      revision = "",
      count = -1,
      cacheBytes = -1L,
      checksum = "",
    )

  private fun loadLocalScanCacheMeta(ctx: Context): LocalScanCacheMeta? {
    val file = File(ctx.filesDir, LOCAL_SCAN_CACHE_META_FILE)
    if (!file.isFile) return null
    val meta = runCatching {
      val obj = JSONObject(file.readText(Charsets.UTF_8))
      LocalScanCacheMeta(
        schemaVersion = obj.optInt("schemaVersion", -1),
        revision = obj.optString("revision", ""),
        count = obj.optInt("count", -1),
        cacheBytes = obj.optLong("cacheBytes", -1L),
        checksum = obj.optString("checksum", ""),
        documentRevision = obj.optString("documentRevision", ""),
        coverValidatedAtMs = obj.optLong("coverValidatedAtMs", 0L),
        coverListFingerprint = obj.optString("coverListFingerprint", ""),
      )
    }.getOrNull() ?: return invalidLocalScanCacheMeta()
    if (
      meta.schemaVersion <= 0 ||
      !LocalScanRevision.isValidFingerprint(meta.revision) ||
      meta.count < 0 ||
      meta.cacheBytes < 0L ||
      !LocalScanChecksum.isValidCrc32Hex(meta.checksum) ||
      meta.coverValidatedAtMs < 0L ||
      (meta.documentRevision.isNotEmpty() && !LocalScanRevision.isValidFingerprint(meta.documentRevision)) ||
      (meta.coverListFingerprint.isNotEmpty() && !LocalScanRevision.isValidFingerprint(meta.coverListFingerprint))
    ) {
      return invalidLocalScanCacheMeta()
    }
    return meta
  }

  private fun isLocalScanCacheValid(ctx: Context, meta: LocalScanCacheMeta): Boolean {
    if (meta.schemaVersion != LocalScanRevision.SCHEMA_VERSION) return false
    if (!LocalScanRevision.isValidFingerprint(meta.revision)) return false
    if (!LocalScanChecksum.isValidCrc32Hex(meta.checksum)) return false
    val file = File(ctx.filesDir, LOCAL_SCAN_CACHE_FILE)
    if (!file.isFile || file.length() <= 0L || file.length() != meta.cacheBytes) return false
    val actualChecksum = runCatching {
      file.inputStream().use { input -> LocalScanChecksum.crc32Hex(input) }
    }.getOrNull() ?: return false
    return actualChecksum == meta.checksum
  }

  private fun loadLocalScanCacheRecords(ctx: Context): List<ScannedLocalTrackRecord>? {
    val file = File(ctx.filesDir, LOCAL_SCAN_CACHE_FILE)
    if (!file.isFile || file.length() == 0L) return null
    return runCatching {
      val arr = JSONArray(file.readText(Charsets.UTF_8))
      val out = ArrayList<ScannedLocalTrackRecord>(arr.length())
      for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        val audioUri = obj.optString("audioUri", "")
        if (audioUri.isEmpty()) continue
        val trackNumber = if (obj.has("trackNumber") && !obj.isNull("trackNumber")) {
          obj.optInt("trackNumber", 0).takeIf { it > 0 }
        } else {
          null
        }
        out.add(
          ScannedLocalTrackRecord(
            id = obj.optString("id", ""),
            title = obj.optString("title", ""),
            artist = obj.optString("artist", ""),
            album = obj.optString("album", ""),
            trackNumber = trackNumber,
            durationMs = obj.optLong("durationMs", 0L),
            codec = obj.optString("codec", ""),
            sizeBytes = obj.optLong("sizeBytes", 0L),
            audioUri = audioUri,
            coverUri = obj.optString("coverUri", "").takeIf { it.isNotEmpty() },
            updatedAtMs = obj.optLong("updatedAtMs", 0L),
          ),
        )
      }
      out
    }.getOrNull()
  }

  private fun recordsToJsonArray(records: List<ScannedLocalTrackRecord>): JSONArray {
    val out = JSONArray()
    for (record in records) {
      val item = JSONObject()
        .put("id", record.id)
        .put("title", record.title)
        .put("artist", record.artist)
        .put("album", record.album)
        .put("durationMs", record.durationMs)
        .put("codec", record.codec)
        .put("sizeBytes", record.sizeBytes)
        .put("audioUri", record.audioUri)
        .put("updatedAtMs", record.updatedAtMs)
      if (record.trackNumber != null) {
        item.put("trackNumber", record.trackNumber)
      }
      if (record.coverUri != null) {
        item.put("coverUri", record.coverUri)
      }
      out.put(item)
    }
    return out
  }

  private fun writeLocalScanCacheRecords(
    ctx: Context,
    records: List<ScannedLocalTrackRecord>,
  ): LocalScanCacheWrite? {
    val target = File(ctx.filesDir, LOCAL_SCAN_CACHE_FILE)
    val payload = recordsToJsonArray(records).toString().toByteArray(Charsets.UTF_8)
    val written = writeFileAtomically(target) { it.writeBytes(payload) }
    if (!written) return null
    return LocalScanCacheWrite(
      bytes = payload.size.toLong(),
      checksum = LocalScanChecksum.crc32Hex(payload),
    )
  }

  private fun writeLocalScanCacheMeta(ctx: Context, meta: LocalScanCacheMeta) {
    val target = File(ctx.filesDir, LOCAL_SCAN_CACHE_META_FILE)
    val payload = JSONObject()
      .put("schemaVersion", meta.schemaVersion)
      .put("revision", meta.revision)
      .put("count", meta.count)
      .put("cacheBytes", meta.cacheBytes)
      .put("checksum", meta.checksum)
      .put("documentRevision", meta.documentRevision)
      .put("coverValidatedAtMs", meta.coverValidatedAtMs)
      .put("coverListFingerprint", meta.coverListFingerprint)
      .toString()
    writeFileAtomically(target) { it.writeText(payload, Charsets.UTF_8) }
  }

  private fun localCoverStateLookup(): LocalScanCoverState {
    val dir = localCoversDir()
    val validCoverIds = HashSet<String>()
    if (dir.isDirectory) {
      val files = dir.listFiles()
      if (files != null) {
        for (file in files) {
          if (!file.name.endsWith(".cover")) continue
          if (file.isFile && file.length() > 0L) {
            validCoverIds.add(file.name.removeSuffix(".cover"))
          }
        }
      }
    }
    return LocalScanCoverState(validCoverIds)
  }

  private fun isLocalCoverUriValid(coverUri: String): Boolean {
    val coverPath = Uri.parse(coverUri).path ?: return false
    return File(coverPath).let { it.isFile && it.length() > 0L }
  }

  private fun collectLocalScanDocuments(
    resolver: ContentResolver,
    folders: List<String>,
  ): List<LocalScanDocument> {
    val documents = ArrayList<LocalScanDocument>()
    val projection = arrayOf(
      DocumentsContract.Document.COLUMN_DOCUMENT_ID,
      DocumentsContract.Document.COLUMN_DISPLAY_NAME,
      DocumentsContract.Document.COLUMN_MIME_TYPE,
      DocumentsContract.Document.COLUMN_SIZE,
      DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    )

    for (folderUriStr in folders) {
      val treeUri = runCatching { Uri.parse(folderUriStr) }.getOrNull() ?: continue
      val rootDocId = runCatching { DocumentsContract.getTreeDocumentId(treeUri) }.getOrNull() ?: continue
      val queue = ArrayDeque<String>()
      val visitedDirs = HashSet<String>()
      queue.addLast(rootDocId)

      while (queue.isNotEmpty()) {
        val dirDocId = queue.removeFirst()
        if (!visitedDirs.add(dirDocId)) continue
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId)
        runCatching {
          resolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
            val idCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val sizeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
            val modifiedCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)

            while (cursor.moveToNext()) {
              if (idCol < 0) continue
              val docId = cursor.getString(idCol) ?: continue
              val displayName = if (nameCol >= 0) cursor.getString(nameCol).orEmpty() else ""
              val mimeType = if (mimeCol >= 0) cursor.getString(mimeCol) else null

              if (mimeType == DocumentsContract.Document.MIME_TYPE_DIR) {
                queue.addLast(docId)
                continue
              }

              val codec = resolveAudioCodec(displayName, mimeType) ?: continue
              val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
              val docUriStr = docUri.toString()
              val trackId = "local_${hashedBaseName(docUriStr).take(24)}"
              val sizeBytes = if (sizeCol >= 0 && !cursor.isNull(sizeCol)) {
                cursor.getLong(sizeCol).coerceAtLeast(0L)
              } else {
                0L
              }
              val lastModified = if (modifiedCol >= 0 && !cursor.isNull(modifiedCol)) {
                cursor.getLong(modifiedCol)
              } else {
                0L
              }
              documents.add(
                LocalScanDocument(
                  audioUri = docUriStr,
                  id = trackId,
                  displayName = displayName,
                  codec = codec,
                  sizeBytes = sizeBytes,
                  lastModified = lastModified,
                ),
              )
            }
          }
        }
      }
    }
    return documents
  }

  private fun extractLocalScanMetadata(ctx: Context, doc: LocalScanDocument): LocalScanExtractedMetadata {
    var title = ""
    var artist = ""
    var album = ""
    var durationMs = 0L
    var trackNumber: Int? = null
    var coverUri: String? = null

    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(ctx, Uri.parse(doc.audioUri))
      title = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.trim().orEmpty()
      artist = (
        retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)?.trim()?.ifEmpty { null }
          ?: retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST)?.trim()?.ifEmpty { null }
      ).orEmpty()
      album = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM)?.trim().orEmpty()
      durationMs = retriever
        .extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
        ?.toLongOrNull()
        ?.coerceAtLeast(0L)
        ?: 0L
      trackNumber = retriever
        .extractMetadata(MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER)
        ?.substringBefore('/')
        ?.trim()
        ?.toIntOrNull()
        ?.takeIf { it > 0 }
      val embeddedArt = runCatching { retriever.embeddedPicture }.getOrNull()
      coverUri = writeLocalCoverIfNeeded(doc.id, embeddedArt)
    } catch (_: Throwable) {
      // Gracefully fall back to filename-derived metadata on unreadable tags.
    } finally {
      runCatching { retriever.release() }
    }
    return LocalScanExtractedMetadata(
      title = title,
      artist = artist,
      album = album,
      durationMs = durationMs,
      trackNumber = trackNumber,
      coverUri = coverUri,
    )
  }

  override fun scanLocalAudioFolders(forceFull: Boolean): Promise<String> =
    Promise.parallel {
      val ctx = context()
      synchronized(localScanLock) {
        scanLocalAudioFoldersLocked(ctx, forceFull)
      }
    }

  private fun scanLocalAudioFoldersLocked(ctx: Context, forceFull: Boolean): String {
    val folders = readLocalAudioFolders(ctx)
    if (folders.isEmpty()) {
      val revision = LocalScanRevision.compute(emptyList(), emptyList()) { false }
      val written = writeLocalScanCacheRecords(ctx, emptyList())
      if (written != null) {
        writeLocalScanCacheMeta(
          ctx,
          LocalScanCacheMeta(
            schemaVersion = LocalScanRevision.SCHEMA_VERSION,
            revision = revision,
            count = 0,
            cacheBytes = written.bytes,
            checksum = written.checksum,
            documentRevision = LocalScanRevision.computeDocuments(emptyList(), emptyList()),
            coverValidatedAtMs = System.currentTimeMillis().coerceAtLeast(0L),
            coverListFingerprint = LocalScanRevision.computeCoverList(emptySet()),
          ),
        )
      }
      return localScanFullEnvelopeJson(revision, "[]")
    }

    val documents = collectLocalScanDocuments(ctx.contentResolver, folders)
    val cacheStore = object : LocalScanCacheStore {
      override fun readMeta(): LocalScanCacheMeta? = loadLocalScanCacheMeta(ctx)

      override fun isCacheValid(meta: LocalScanCacheMeta): Boolean = isLocalScanCacheValid(ctx, meta)

      override fun readRecords(): List<ScannedLocalTrackRecord>? = loadLocalScanCacheRecords(ctx)

      override fun writeRecords(records: List<ScannedLocalTrackRecord>): LocalScanCacheWrite? =
        writeLocalScanCacheRecords(ctx, records)

      override fun writeMeta(meta: LocalScanCacheMeta) = writeLocalScanCacheMeta(ctx, meta)
    }
    val engine = LocalLibraryScanEngine(
      cache = cacheStore,
      loadCoverState = { localCoverStateLookup() },
      extractMetadata = { doc -> extractLocalScanMetadata(ctx, doc) },
      isCoverUriValid = { coverUri -> isLocalCoverUriValid(coverUri) },
      forceFullKillSwitch = {
        prefs().getString(LOCAL_SCAN_BYPASS_SENTINEL_KEY, null)?.trim() == "1"
      },
    )
    val result = engine.scan(folders, documents, forceFull)
    return result.sentinelJson()
      ?: localScanFullEnvelopeJson(
        result.revision,
        recordsToJsonArray(result.records ?: emptyList()).toString(),
      )
  }

  companion object : HybridGracePlatformSpec.Companion {
    private const val TAG = "GracePlatform"
    private const val KEY_PIN_INDEX = "__grace_pin_index_v1"
    private const val KEY_CONNECTION = "grace.connection.v1"
    private const val KEY_PIN_REVISIONS = "grace.pinRevisions.v1"
    private const val KEY_OFFLINE_POLICY = "grace.offline.policy.v1"
    private const val KEY_POLICY_PINS = "grace.offline.policy_pins.v1"
    private const val KEY_APPEARANCE = "grace.appearance.v1"
    private const val KEY_CELLULAR_LOSSLESS = "grace.cellular.lossless.v1"
    private const val KEY_LEGACY_MIGRATED = "__grace_legacy_compose_migrated_v1"
    private const val KEY_LEGACY_OFFLINE_MIGRATED = "__grace_legacy_compose_offline_migrated_v1"
    private const val KEY_LOCAL_AUDIO_FOLDERS = "__grace_local_audio_folders_v1"
    private const val LOCAL_SCAN_BYPASS_SENTINEL_KEY = "grace.mobile.localTracks.bypassSentinel.v1"
    private const val LOCAL_SCAN_CACHE_FILE = "local_scan_cache_v1.json"
    private const val LOCAL_SCAN_CACHE_META_FILE = "local_scan_cache_v1.meta.json"
    private const val IMAGE_ACCEPT_HEADER = "image/webp, image/jpeg"
    private const val KV_BLOB_THRESHOLD = 4096
    private const val KV_BLOB_CACHE_MAX_CHARS = 512 * 1024
    private const val HASH_CACHE_MAX_ENTRIES = 2048
    private const val LOCAL_AUDIO_URI_CACHE_LIMIT = 8_192
    private const val LOCAL_AUDIO_URI_ABSENT = "\u0000__GRACE_AUDIO_URI_ABSENT__"
    private const val KV_ABSENT = "\u0000__GRACE_KV_ABSENT__"
    private const val KV_OVERSIZED = "\u0000__GRACE_KV_OVERSIZED__"
    private const val COVER_CACHE_MAX_BYTES = 64L shl 20
    private const val COVER_CACHE_TRIM_TARGET_BYTES = 48L shl 20
    private const val MAX_CACHED_COVER_BYTES = 8 shl 20
    private const val PIN_INDEX_FLUSH_DEBOUNCE_MS = 1_000L
    private const val PIN_INDEX_VALIDATION_MAX_ATTEMPTS = 3
    private const val PIN_INDEX_COMPACT_FILE = "grace_pin_index_v2.idx"
    private const val PIN_INDEX_ACTIVE_VALIDATION_PERIOD_MS = 60_000L
    private const val PIN_INDEX_ACTIVE_VALIDATION_MIN_INTERVAL_MS = 5_000L
    private const val ACTIVE_VALIDATION_ENTRY_LIMIT = 512
    private const val PIN_INDEX_ROLLING_VALIDATION_LIMIT = 64
    private const val REQUEST_PICK_LOCAL_AUDIO_FOLDER = 4102
    private val kvBlobStateLock = Any()
    private val kvBlobCache = ConcurrentHashMap<String, String>()
    private val kvBlobKeys = ConcurrentHashMap.newKeySet<String>()
    private val kvBlobWriteGen = ConcurrentHashMap<String, Long>()
    private val kvPendingOversizedWrites = ConcurrentHashMap<String, Pair<Long, String>>()
    private val hashBaseNameCache = object : LinkedHashMap<String, String>(256, 0.75f, true) {
      override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?): Boolean =
        size > HASH_CACHE_MAX_ENTRIES
    }
    private val sha256Digest: ThreadLocal<MessageDigest> =
      ThreadLocal.withInitial<MessageDigest> { MessageDigest.getInstance("SHA-256") }
    private val legacyMigrationLock = Any()
    private val localScanLock = Any()
    private val folderListLock = Any()
    private val folderPickLock = Any()
    @Volatile private var legacyMigrationChecked = false
    @Volatile private var legacyOfflineMigrationChecked = false
    private val pinIndexPrewarmLock = Any()
    private var pinIndexPrewarmFuture: CompletableFuture<OfflinePinIndexLoad>? = null
    private val pinIndexLoadedByInstance = AtomicBoolean(false)

    @Volatile private var appContext: Context? = null
    @Volatile private var activeInstanceRef: WeakReference<HybridGracePlatform>? = null
    @Volatile private var currentActivityRef: WeakReference<Activity>? = null
    @Volatile private var pendingUrl: String? = null
    @Volatile private var urlListener: Callback<(url: String) -> Unit>? = null
    @Volatile private var backPressListener: Callback<() -> Unit>? = null
    @Volatile private var visibilityListener: Callback<(visible: Boolean) -> Unit>? = null
    @Volatile private var mediaVolumeListener: Callback<(volume: Double) -> Unit>? = null
    @Volatile private var mediaVolumeReceiver: BroadcastReceiver? = null
    private val mediaVolumeLock = Any()
    @Volatile private var appVisible: Boolean = true
    @Volatile private var pendingFolderPick: Promise<String>? = null

    private fun readNormalizedMediaVolume(ctx: Context): Double {
      val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return -1.0
      val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
      if (max <= 0) return -1.0
      val cur = am.getStreamVolume(AudioManager.STREAM_MUSIC).coerceIn(0, max)
      return cur.toDouble() / max.toDouble()
    }

    private fun unregisterMediaVolumeReceiverLocked(ctx: Context?) {
      val existing = mediaVolumeReceiver ?: return
      mediaVolumeReceiver = null
      if (ctx != null) {
        runCatching { ctx.unregisterReceiver(existing) }
      }
    }

    private fun updateMediaVolumeListener(
      ctx: Context,
      listener: Callback<(volume: Double) -> Unit>?,
    ) {
      synchronized(mediaVolumeLock) {
        mediaVolumeListener = listener
        if (listener == null) {
          unregisterMediaVolumeReceiverLocked(ctx)
          return
        }
        if (mediaVolumeReceiver == null) {
          val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
              if (intent?.action != "android.media.VOLUME_CHANGED_ACTION") return
              val streamType = intent.getIntExtra("android.media.EXTRA_VOLUME_STREAM_TYPE", -1)
              if (streamType != AudioManager.STREAM_MUSIC) return
              val cb = mediaVolumeListener ?: return
              val appCtx = context?.applicationContext ?: appContext ?: return
              val vol = readNormalizedMediaVolume(appCtx)
              if (vol >= 0.0) {
                cb.callAndForget(vol)
              }
            }
          }
          val filter = IntentFilter("android.media.VOLUME_CHANGED_ACTION")
          runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
              ctx.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
              ctx.registerReceiver(receiver, filter)
            }
            mediaVolumeReceiver = receiver
          }
        }
      }
    }

    override fun constructor(): HybridGracePlatform = HybridGracePlatform()

    private fun kvBlobsDir(ctx: Context): File =
      File(ctx.filesDir, "kv_blobs").apply { mkdirs() }

    private fun kvBlobFile(ctx: Context, key: String): File =
      File(kvBlobsDir(ctx), "${nitroHashedBaseName(key)}.val")

    private fun pinIndexCompactFile(ctx: Context): File =
      File(ctx.filesDir, PIN_INDEX_COMPACT_FILE)

    private fun currentPinIndexPrewarmFuture(): CompletableFuture<OfflinePinIndexLoad>? =
      synchronized(pinIndexPrewarmLock) { pinIndexPrewarmFuture }

    private fun startPinIndexPrewarm(ctx: Context): CompletableFuture<OfflinePinIndexLoad> {
      synchronized(pinIndexPrewarmLock) {
        pinIndexPrewarmFuture?.let { return it }
        val future = CompletableFuture<OfflinePinIndexLoad>()
        pinIndexPrewarmFuture = future
        val appCtx = ctx.applicationContext
        Thread({
          val result = runCatching {
            loadPinIndexFromDisk(appCtx, persistCompact = !pinIndexLoadedByInstance.get())
          }.getOrElse { emptyPinIndexLoad() }
          future.complete(result)
        }, "grace-pin-index-warmup").apply {
          isDaemon = true
          start()
        }
        return future
      }
    }

    fun prewarmPinIndex(ctx: Context) {
      if (pinIndexLoadedByInstance.get()) return
      runCatching { startPinIndexPrewarm(ctx.applicationContext) }
    }

    private fun emptyPinIndexLoad(): OfflinePinIndexLoad =
      OfflinePinIndexLoad(
        LinkedHashMap(),
        needsBlobMigration = false,
        needsCompactWrite = false,
        fromCompact = false,
      )

    private fun loadPinIndexFromDisk(
      ctx: Context,
      persistCompact: Boolean = false,
    ): OfflinePinIndexLoad {
      val compactFile = pinIndexCompactFile(ctx)
      val legacyBlobFile = kvBlobFile(ctx, KEY_PIN_INDEX)
      val readLegacyFallback = {
        ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
          .getString(KEY_PIN_INDEX, null)
      }
      return if (persistCompact) {
        OfflinePinIndex.loadPinIndexAndPersistCompact(
          compactFile,
          legacyBlobFile,
          readLegacyFallback,
          ::parseLegacyPinIndexJson,
        )
      } else {
        OfflinePinIndex.loadPinIndexFromFiles(
          compactFile,
          legacyBlobFile,
          readLegacyFallback,
          ::parseLegacyPinIndexJson,
        )
      }
    }

    private fun parseLegacyPinIndexJson(raw: String): Map<String, String> {
      val out = LinkedHashMap<String, String>()
      val obj = JSONObject(raw)
      val keys = obj.keys()
      while (keys.hasNext()) {
        val k = keys.next()
        val v = obj.optString(k, "")
        if (k.isNotEmpty() && v.isNotEmpty()) out[k] = v
      }
      return out
    }

    private fun readKvItemRaw(
      ctx: Context,
      key: String,
      prefs: SharedPreferences,
    ): String? {
      val cached = kvBlobCache[key]
      if (cached != null) {
        if (cached === KV_ABSENT) return prefs.getString(key, null)
        if (cached !== KV_OVERSIZED) return cached
        kvPendingOversizedWrites[key]?.let { return it.second }
        val blobFile = kvBlobFile(ctx, key)
        if (blobFile.isFile) {
          val fromFile = runCatching { blobFile.readText(Charsets.UTF_8) }.getOrNull()
          if (fromFile != null) {
            kvBlobKeys.add(key)
            return fromFile
          }
        }
        return prefs.getString(key, null)
      }
      val blobFile = kvBlobFile(ctx, key)
      if (blobFile.isFile) {
        val fromFile = runCatching { blobFile.readText(Charsets.UTF_8) }.getOrNull()
        if (fromFile != null) {
          kvBlobKeys.add(key)
          kvBlobCache[key] = if (fromFile.length <= KV_BLOB_CACHE_MAX_CHARS) fromFile else KV_OVERSIZED
          return fromFile
        }
      }
      return prefs.getString(key, null)
    }

    internal fun readKvItem(ctx: Context, key: String): String? =
      readKvItemRaw(ctx, key, ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE))

    private fun sampledDecodeOptions(bytes: ByteArray): BitmapFactory.Options {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      var sampleSize = 1
      val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
      while (maxDim / sampleSize > 128) sampleSize *= 2
      return BitmapFactory.Options().apply { inSampleSize = sampleSize }
    }

    fun readConnection(ctx: Context): Pair<String, String>? {
      migrateLegacyComposeSessionIfNeeded(ctx)
      val raw = readKvItem(ctx, KEY_CONNECTION) ?: return null
      return runCatching {
        val obj = JSONObject(raw)
        val serverUrl = obj.optString("serverUrl", "").trim().trimEnd('/')
        val token = obj.optString("token", "").trim()
        if (serverUrl.isEmpty() || token.isEmpty()) null else serverUrl to token
      }.getOrNull()
    }

    private fun legacyComposeDigest(value: String): String {
      val bytes = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
      return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    private fun nitroHashedBaseName(trackId: String): String {
      synchronized(hashBaseNameCache) {
        hashBaseNameCache[trackId]?.let { return it }
      }
      val md = sha256Digest.get() ?: MessageDigest.getInstance("SHA-256")
      md.reset()
      val digest = md.digest(trackId.toByteArray(Charsets.UTF_8))
      val result = bytesToLowerHex(digest, 16)
      synchronized(hashBaseNameCache) {
        hashBaseNameCache[trackId] = result
      }
      return result
    }

    private fun decryptLegacyComposeSession(ctx: Context): Pair<String, JSONObject>? {
      val legacy = ctx.getSharedPreferences("grace", Context.MODE_PRIVATE)
      val encrypted = legacy.getString("session", null)
      if (encrypted.isNullOrBlank()) return null
      return runCatching {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val key = keyStore.getKey("grace-session", null) as? SecretKey ?: return@runCatching null
        val raw = Base64.getUrlDecoder().decode(encrypted)
        if (raw.size <= 12) return@runCatching null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw, 0, 12))
        val payload = JSONObject(String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8))
        val serverUrl =
          legacy.getString("server", null)?.trim()?.trimEnd('/')?.ifEmpty { null }
            ?: "https://grace.c-137.me"
        serverUrl to payload
      }.getOrNull()
    }

    private fun moveOrCopyFile(src: File, dst: File): Boolean {
      if (src.renameTo(dst)) return true
      return runCatching {
        src.inputStream().use { input ->
          dst.outputStream().use { output -> input.copyTo(output) }
        }
        if (dst.isFile && dst.length() == src.length()) {
          src.delete()
          true
        } else {
          dst.delete()
          false
        }
      }.getOrDefault(false)
    }

    private fun migrateLegacyComposeSessionIfNeeded(ctx: Context) {
      if (legacyMigrationChecked) return
      synchronized(legacyMigrationLock) {
        if (legacyMigrationChecked) return
        val kv = ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
        if (kv.getBoolean(KEY_LEGACY_MIGRATED, false) || kv.contains(KEY_CONNECTION)) {
          legacyMigrationChecked = true
          return
        }
        val editor = kv.edit().putBoolean(KEY_LEGACY_MIGRATED, true)
        val decrypted = decryptLegacyComposeSession(ctx)
        if (decrypted != null) {
          val (serverUrl, payload) = decrypted
          val token = payload.optString("token", "").trim()
          if (token.isNotEmpty()) {
            val conn = JSONObject().put("serverUrl", serverUrl).put("token", token)
            editor.putString(KEY_CONNECTION, conn.toString())
          }
        }
        editor.commit()
        legacyMigrationChecked = true
      }
    }

    private fun migrateLegacyComposeOfflineIfNeeded(ctx: Context) {
      if (legacyOfflineMigrationChecked) return
      synchronized(legacyMigrationLock) {
        if (legacyOfflineMigrationChecked) return
        val kv = ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
        if (kv.getBoolean(KEY_LEGACY_OFFLINE_MIGRATED, false)) {
          legacyOfflineMigrationChecked = true
          return
        }
        val decrypted = decryptLegacyComposeSession(ctx)
        val editor = kv.edit().putBoolean(KEY_LEGACY_OFFLINE_MIGRATED, true)
        if (decrypted != null) {
          runCatching {
            val (serverUrl, payload) = decrypted
            val userId = payload.optString("id", "").trim()
            if (userId.isEmpty()) return@runCatching
            val account = legacyComposeDigest("$serverUrl\n$userId")
            val accountPrefs = ctx.getSharedPreferences(account, Context.MODE_PRIVATE)
            val legacyDir = File(ctx.filesDir, account)

            val offlineAudioDir = File(ctx.filesDir, "offline_audio").apply { mkdirs() }
            val offlineLyricsDir = File(ctx.filesDir, "offline_lyrics").apply { mkdirs() }

            val pinIndex = mutableMapOf<String, String>()
            kv.getString(KEY_PIN_INDEX, null)?.let { raw ->
              runCatching {
                val obj = JSONObject(raw)
                val keys = obj.keys()
                while (keys.hasNext()) {
                  val k = keys.next()
                  val v = obj.optString(k, "")
                  if (k.isNotEmpty() && v.isNotEmpty()) pinIndex[k] = v
                }
              }
            }

            var pinIndexChanged = false
            val legacyPins = accountPrefs.getStringSet("pins", emptySet()).orEmpty()
            if (legacyDir.isDirectory && legacyPins.isNotEmpty()) {
              for (trackId in legacyPins) {
                if (trackId.isBlank()) continue
                val legacyHash = legacyComposeDigest(trackId)
                val legacyAudio = File(legacyDir, legacyHash)
                val baseName = nitroHashedBaseName(trackId)
                val targetName = "$baseName.audio"
                val targetAudio = File(offlineAudioDir, targetName)

                if (targetAudio.isFile && targetAudio.length() > 0L) {
                  if (pinIndex[trackId] != targetName) {
                    pinIndex[trackId] = targetName
                    pinIndexChanged = true
                  }
                  if (legacyAudio.exists()) legacyAudio.delete()
                } else if (legacyAudio.isFile && legacyAudio.length() > 0L) {
                  if (moveOrCopyFile(legacyAudio, targetAudio)) {
                    pinIndex[trackId] = targetName
                    pinIndexChanged = true
                  }
                }

                val legacyLyrics = File(legacyDir, "$legacyHash.lyrics")
                val targetLyrics = File(offlineLyricsDir, "$baseName.json")
                if (legacyLyrics.isFile && legacyLyrics.length() > 0L) {
                  if (!targetLyrics.isFile || targetLyrics.length() == 0L) {
                    moveOrCopyFile(legacyLyrics, targetLyrics)
                  } else {
                    legacyLyrics.delete()
                  }
                }
              }

              // Clean up legacy cover cache files once pins have been adopted so storage is not duplicated.
              legacyDir.listFiles()?.forEach { f ->
                if (f.isFile && (f.name.endsWith(".cover1024") || f.name.endsWith(".cover"))) {
                  f.delete()
                }
              }
              if (legacyDir.listFiles().isNullOrEmpty()) {
                legacyDir.delete()
              }
            }

            if (pinIndexChanged) {
              val obj = JSONObject()
              for ((k, v) in pinIndex) obj.put(k, v)
              editor.putString(KEY_PIN_INDEX, obj.toString())
            }

            // Adopt recorded audio revisions so migrated tracks are not redownloaded on next sync.
            val legacyVersionsRaw = accountPrefs.getString("pinVersions", null)
            if (!legacyVersionsRaw.isNullOrBlank()) {
              runCatching {
                val mergedRevs = JSONObject(kv.getString(KEY_PIN_REVISIONS, null) ?: "{}")
                val legacyRevs = JSONObject(legacyVersionsRaw)
                val keys = legacyRevs.keys()
                var revsChanged = false
                while (keys.hasNext()) {
                  val id = keys.next()
                  val rev = legacyRevs.optString(id, "")
                  if (rev.contains(":") && !mergedRevs.has(id) && pinIndex.containsKey(id)) {
                    mergedRevs.put(id, rev)
                    revsChanged = true
                  }
                }
                if (revsChanged) {
                  editor.putString(KEY_PIN_REVISIONS, mergedRevs.toString())
                }
              }
            }

            // Adopt offline policy and policy-managed pin set if not already configured in Nitro.
            if (!kv.contains(KEY_OFFLINE_POLICY)) {
              val mappedPolicy = when (accountPrefs.getString("offline_policy", null)) {
                "favorites" -> "favorites"
                "recent" -> "recent"
                "favorites_recent", "favorites_and_recent" -> "favorites_and_recent"
                else -> null
              }
              if (mappedPolicy != null) {
                editor.putString(KEY_OFFLINE_POLICY, mappedPolicy)
              }
            }
            val legacyPolicyPins = accountPrefs.getStringSet("policy_pins", emptySet()).orEmpty()
            if (legacyPolicyPins.isNotEmpty() && !kv.contains(KEY_POLICY_PINS)) {
              val arr = org.json.JSONArray()
              for (id in legacyPolicyPins) {
                if (id.isNotBlank() && pinIndex.containsKey(id)) arr.put(id)
              }
              if (arr.length() > 0) {
                editor.putString(KEY_POLICY_PINS, arr.toString())
              }
            }
            if (!kv.contains(KEY_APPEARANCE)) {
              val legacyAppearance = accountPrefs.getString("appearance", null)
              if (legacyAppearance == "light" || legacyAppearance == "dark" || legacyAppearance == "system") {
                editor.putString(KEY_APPEARANCE, legacyAppearance)
              }
            }
            if (!kv.contains(KEY_CELLULAR_LOSSLESS) && accountPrefs.contains("cellularLossless")) {
              val legacyCellular = accountPrefs.getBoolean("cellularLossless", false)
              editor.putString(KEY_CELLULAR_LOSSLESS, if (legacyCellular) "true" else "false")
            }
          }
        }
        editor.commit()
        legacyOfflineMigrationChecked = true
        activeInstanceRef?.get()?.invalidateOfflineAudioCaches()
      }
    }

    fun initContext(activity: Activity) {
      appContext = activity.applicationContext
      currentActivityRef = WeakReference(activity)
      migrateLegacyComposeSessionIfNeeded(activity.applicationContext)
      migrateLegacyComposeOfflineIfNeeded(activity.applicationContext)
      prewarmPinIndex(activity.applicationContext)
    }

    fun handleOpenUrl(url: String) {
      val listener = urlListener
      if (listener == null) {
        pendingUrl = url
      } else {
        listener.callAndForget(url)
      }
    }

    fun handleBackPress(): Boolean {
      val listener = backPressListener ?: return false
      listener.callAndForget()
      return true
    }

    fun handleVisibilityChanged(visible: Boolean) {
      if (appVisible == visible) return
      appVisible = visible
      if (visible) {
        activeInstanceRef?.get()?.onAppBecameVisible()
      } else {
        activeInstanceRef?.get()?.flushPinIndexNow()
      }
      visibilityListener?.callAndForget(visible)
    }

    fun clearJsListeners() {
      urlListener = null
      backPressListener = null
      visibilityListener = null
      synchronized(mediaVolumeLock) {
        mediaVolumeListener = null
        unregisterMediaVolumeReceiverLocked(appContext)
      }
      resolvePendingFolderPick("")
    }

    private fun readLocalAudioFolders(ctx: Context): List<String> =
      synchronized(folderListLock) {
        val raw = ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
          .getString(KEY_LOCAL_AUDIO_FOLDERS, null)
          ?: return emptyList()
        val out = mutableListOf<String>()
        val seen = HashSet<String>()
        runCatching {
          val arr = JSONArray(raw)
          for (i in 0 until arr.length()) {
            val uri = arr.optString(i, "").trim()
            if (uri.isNotEmpty() && seen.add(uri)) {
              out.add(uri)
            }
          }
        }
        out
      }

    private fun writeLocalAudioFolders(ctx: Context, folders: List<String>) {
      synchronized(folderListLock) {
        val arr = JSONArray()
        for (folder in folders) {
          if (folder.isNotBlank()) arr.put(folder)
        }
        ctx.getSharedPreferences("grace_nitro_kv", Context.MODE_PRIVATE)
          .edit()
          .putString(KEY_LOCAL_AUDIO_FOLDERS, arr.toString())
          .apply()
      }
    }

    private fun addLocalAudioFolder(ctx: Context, uri: String) {
      synchronized(folderListLock) {
        val current = readLocalAudioFolders(ctx).toMutableList()
        if (!current.contains(uri)) {
          current.add(uri)
          writeLocalAudioFolders(ctx, current)
        }
      }
    }

    private fun removeStoredLocalAudioFolder(ctx: Context, uri: String) {
      synchronized(folderListLock) {
        val filtered = readLocalAudioFolders(ctx).filter { it != uri }
        writeLocalAudioFolders(ctx, filtered)
      }
    }

    private fun resolvePendingFolderPick(value: String) {
      val promise = synchronized(folderPickLock) {
        val active = pendingFolderPick
        pendingFolderPick = null
        active
      }
      promise?.resolve(value)
    }

    fun handleActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != REQUEST_PICK_LOCAL_AUDIO_FOLDER) return
      if (resultCode != Activity.RESULT_OK) {
        resolvePendingFolderPick("")
        return
      }
      val treeUri = data?.data
      if (treeUri == null) {
        resolvePendingFolderPick("")
        return
      }
      val ctx = appContext ?: currentActivityRef?.get()?.applicationContext
      if (ctx == null) {
        resolvePendingFolderPick("")
        return
      }
      val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION
      try {
        ctx.contentResolver.takePersistableUriPermission(treeUri, flags)
      } catch (e: RuntimeException) {
        Log.e(TAG, "Failed to persist local audio folder permission", e)
        resolvePendingFolderPick("")
        return
      }
      val uriStr = treeUri.toString()
      addLocalAudioFolder(ctx, uriStr)
      resolvePendingFolderPick(uriStr)
    }
  }
}
