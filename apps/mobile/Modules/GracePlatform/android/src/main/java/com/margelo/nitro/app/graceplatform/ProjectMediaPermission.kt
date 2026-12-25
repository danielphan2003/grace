package com.margelo.nitro.app.graceplatform

import android.app.AppOpsManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.Process
import androidx.annotation.Keep
import com.margelo.nitro.core.Promise
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import rikka.shizuku.Shizuku

/**
 * Lightweight Shizuku UserService (runs in Shizuku's shell/root process) that sets
 * `PROJECT_MEDIA` via `cmd appops set` so Grace can capture internal playback audio without
 * showing Android's per-session MediaProjection dialog.
 *
 * Uses a plain Binder subclass with manual parcel marshaling so no AIDL codegen or hidden
 * Android framework stubs are required.
 */
@Keep
class ProjectMediaShizukuService : Binder() {
  override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
    return when (code) {
      TRANSACTION_SET_PROJECT_MEDIA -> {
        data.enforceInterface(DESCRIPTOR)
        val packageName = data.readString().orEmpty().trim()
        val allow = data.readInt() != 0
        val (exitCode, detail) = applyProjectMediaMode(packageName, allow)
        reply?.writeNoException()
        reply?.writeInt(exitCode)
        reply?.writeString(detail)
        true
      }
      TRANSACTION_DESTROY,
      SHIZUKU_USER_SERVICE_DESTROY -> {
        reply?.writeNoException()
        Thread {
          runCatching { Thread.sleep(50L) }
          kotlin.system.exitProcess(0)
        }.start()
        true
      }
      else -> super.onTransact(code, data, reply, flags)
    }
  }

  private fun applyProjectMediaMode(packageName: String, allow: Boolean): Pair<Int, String> {
    if (!ProjectMediaPermissionManager.isValidPackageName(packageName)) {
      return -1 to "Invalid package name."
    }
    val mode = if (allow) "allow" else "default"
    val candidates = listOf(
      listOf("cmd", "appops", "set", packageName, "PROJECT_MEDIA", mode),
      listOf("appops", "set", packageName, "PROJECT_MEDIA", mode),
    )
    var lastError = "Failed to execute appops command."
    for (command in candidates) {
      val attempt = runCommand(command)
      if (attempt.first == 0) {
        return 0 to "ok"
      }
      if (attempt.second.isNotBlank()) {
        lastError = attempt.second
      }
    }
    return 1 to lastError
  }

  private fun runCommand(command: List<String>): Pair<Int, String> {
    return runCatching {
      val process = ProcessBuilder(command)
        .redirectErrorStream(true)
        .start()
      val output = StringBuilder()
      val readerThread = Thread {
        runCatching {
          BufferedReader(InputStreamReader(process.inputStream)).use { reader ->
            var line = reader.readLine()
            while (line != null && output.length < 1024) {
              if (output.isNotEmpty()) output.append('\n')
              output.append(line)
              line = reader.readLine()
            }
          }
        }
      }
      readerThread.start()
      val finished = process.waitFor(COMMAND_TIMEOUT_MS, TimeUnit.MILLISECONDS)
      if (!finished) {
        process.destroyForcibly()
        readerThread.join(500L)
        return@runCatching -2 to "Timed out running ${command.first()}."
      }
      readerThread.join(500L)
      process.exitValue() to output.toString().trim()
    }.getOrElse { err ->
      -1 to (err.message ?: "Command failed.")
    }
  }

  companion object {
    const val DESCRIPTOR = "me.c137.grace.IProjectMediaShizuku"
    const val TRANSACTION_SET_PROJECT_MEDIA = IBinder.FIRST_CALL_TRANSACTION
    const val TRANSACTION_DESTROY = IBinder.FIRST_CALL_TRANSACTION + 1
    // Standard Shizuku UserService destroy transaction code (16777114).
    const val SHIZUKU_USER_SERVICE_DESTROY = 16777114
    private const val COMMAND_TIMEOUT_MS = 5_000L
  }
}

internal object ProjectMediaPermissionManager {
  const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
  private const val OPSTR_PROJECT_MEDIA = "android:project_media"
  private const val SHIZUKU_PERMISSION_REQUEST_CODE = 4939
  private const val PERMISSION_TIMEOUT_MS = 30_000L
  private const val SERVICE_TIMEOUT_MS = 15_000L
  private val PACKAGE_NAME_REGEX = Regex("^[a-zA-Z0-9._]+$")
  private val grantInFlight = AtomicBoolean(false)

  fun isValidPackageName(packageName: String): Boolean =
    packageName.isNotEmpty() && packageName.length <= 128 && PACKAGE_NAME_REGEX.matches(packageName)

  fun buildAdbCommand(packageName: String): String =
    "adb shell appops set $packageName PROJECT_MEDIA allow"

  fun isSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

  fun isProjectMediaAllowed(context: Context): Boolean {
    if (!isSupported()) return false
    return runCatching {
      val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
        ?: return@runCatching false
      val mode = appOps.unsafeCheckOpNoThrow(
        OPSTR_PROJECT_MEDIA,
        Process.myUid(),
        context.packageName,
      )
      mode == AppOpsManager.MODE_ALLOWED
    }.getOrDefault(false)
  }

  fun isShizukuInstalled(context: Context): Boolean {
    return runCatching {
      val pm = context.packageManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        pm.getPackageInfo(SHIZUKU_PACKAGE, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(SHIZUKU_PACKAGE, 0)
      }
      true
    }.getOrDefault(false)
  }

  fun isShizukuRunning(): Boolean =
    runCatching { Shizuku.pingBinder() }.getOrDefault(false)

  fun isShizukuAuthorized(): Boolean {
    if (!isShizukuRunning()) return false
    return runCatching {
      !Shizuku.isPreV11() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)
  }

  fun getStatusJson(context: Context): String {
    val pkg = context.packageName
    val running = isShizukuRunning()
    val installed = running || isShizukuInstalled(context)
    val authorized = if (running) isShizukuAuthorized() else false
    return JSONObject()
      .put("supported", isSupported())
      .put("allowed", isProjectMediaAllowed(context))
      .put("shizukuInstalled", installed)
      .put("shizukuRunning", running)
      .put("shizukuAuthorized", authorized)
      .put("packageName", pkg)
      .put("adbCommand", buildAdbCommand(pkg))
      .toString()
  }

  fun openShizukuApp(context: Context): Boolean {
    return runCatching {
      val launch = context.packageManager.getLaunchIntentForPackage(SHIZUKU_PACKAGE)
        ?: return@runCatching false
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(launch)
      true
    }.getOrDefault(false)
  }

  fun grantViaShizuku(context: Context): Promise<String> {
    val appContext = context.applicationContext
    if (!isSupported()) {
      return Promise.resolved(
        resultJson(false, false, "Internal audio capture requires Android 10 or newer."),
      )
    }
    if (isProjectMediaAllowed(appContext)) {
      return Promise.resolved(
        resultJson(true, true, "Internal audio capture is already enabled without prompts."),
      )
    }
    if (!grantInFlight.compareAndSet(false, true)) {
      return Promise.resolved(
        resultJson(false, isProjectMediaAllowed(appContext), "Shizuku grant is already in progress."),
      )
    }

    val promise = Promise<String>()
    Thread({
      try {
        val result = executeShizukuGrant(appContext)
        promise.resolve(result)
      } catch (err: Throwable) {
        val allowed = isProjectMediaAllowed(appContext)
        promise.resolve(
          resultJson(allowed, allowed, err.message ?: "Failed to grant PROJECT_MEDIA via Shizuku."),
        )
      } finally {
        grantInFlight.set(false)
      }
    }, "GraceShizukuGrant").start()
    return promise
  }

  private fun executeShizukuGrant(context: Context): String {
    if (!isShizukuRunning()) {
      val message = if (isShizukuInstalled(context)) {
        "Shizuku is installed but not running. Start Shizuku and try again."
      } else {
        "Shizuku is not running on this device. Start Shizuku or run the ADB command below."
      }
      return resultJson(false, false, message)
    }
    if (runCatching { Shizuku.isPreV11() }.getOrDefault(true)) {
      return resultJson(false, false, "Shizuku v11 or newer is required.")
    }

    val hasPermission = runCatching {
      Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
    }.getOrDefault(false)

    if (!hasPermission) {
      val granted = requestShizukuPermissionSync()
      if (!granted) {
        return resultJson(false, isProjectMediaAllowed(context), "Shizuku permission was not granted.")
      }
    }

    val (exitCode, detail) = invokeProjectMediaUserService(context)
    val allowed = isProjectMediaAllowed(context)
    return if (exitCode == 0 && allowed) {
      resultJson(
        true,
        true,
        "Granted via Shizuku. You can stop Shizuku now; the permission stays active.",
      )
    } else if (allowed) {
      resultJson(true, true, "Internal audio capture is now enabled without prompts.")
    } else {
      val reason = detail.ifBlank { "Shizuku could not update PROJECT_MEDIA (exit $exitCode)." }
      resultJson(false, false, reason)
    }
  }

  private fun requestShizukuPermissionSync(): Boolean {
    val latch = CountDownLatch(1)
    val grantResult = AtomicInteger(PackageManager.PERMISSION_DENIED)
    val listener = Shizuku.OnRequestPermissionResultListener { requestCode, result ->
      if (requestCode == SHIZUKU_PERMISSION_REQUEST_CODE) {
        grantResult.set(result)
        latch.countDown()
      }
    }
    Shizuku.addRequestPermissionResultListener(listener)
    try {
      Handler(Looper.getMainLooper()).post {
        runCatching {
          Shizuku.requestPermission(SHIZUKU_PERMISSION_REQUEST_CODE)
        }.onFailure {
          latch.countDown()
        }
      }
      latch.await(PERMISSION_TIMEOUT_MS, TimeUnit.MILLISECONDS)
      return grantResult.get() == PackageManager.PERMISSION_GRANTED
    } finally {
      runCatching { Shizuku.removeRequestPermissionResultListener(listener) }
    }
  }

  private fun invokeProjectMediaUserService(context: Context): Pair<Int, String> {
    val args = Shizuku.UserServiceArgs(
      ComponentName(context.packageName, ProjectMediaShizukuService::class.java.name),
    )
      .daemon(false)
      .processNameSuffix("appops")
      .debuggable(false)
      .version(1)

    val connectedLatch = CountDownLatch(1)
    val binderRef = AtomicReference<IBinder?>(null)
    val connection = object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
        if (service != null && service.pingBinder()) {
          binderRef.set(service)
        }
        connectedLatch.countDown()
      }

      override fun onServiceDisconnected(name: ComponentName?) {
        connectedLatch.countDown()
      }
    }

    var bound = false
    try {
      Shizuku.bindUserService(args, connection)
      bound = true
      if (!connectedLatch.await(SERVICE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
        return -1 to "Timed out connecting to Shizuku user service."
      }
      val binder = binderRef.get()
        ?: return -1 to "Shizuku user service did not return a binder."

      val data = Parcel.obtain()
      val reply = Parcel.obtain()
      return try {
        data.writeInterfaceToken(ProjectMediaShizukuService.DESCRIPTOR)
        data.writeString(context.packageName)
        data.writeInt(1)
        val ok = binder.transact(
          ProjectMediaShizukuService.TRANSACTION_SET_PROJECT_MEDIA,
          data,
          reply,
          0,
        )
        if (!ok) {
          -1 to "Shizuku transaction failed."
        } else {
          reply.readException()
          val exitCode = reply.readInt()
          val detail = reply.readString().orEmpty()
          exitCode to detail
        }
      } finally {
        data.recycle()
        reply.recycle()
      }
    } catch (err: Throwable) {
      return -1 to (err.message ?: "Failed to call Shizuku user service.")
    } finally {
      if (bound) {
        runCatching { Shizuku.unbindUserService(args, connection, true) }
      }
    }
  }

  private fun resultJson(ok: Boolean, allowed: Boolean, message: String): String =
    JSONObject()
      .put("ok", ok)
      .put("allowed", allowed)
      .put("message", message)
      .toString()
}
