package me.c137.grace

import java.util.concurrent.locks.ReentrantLock

class RecognizeWaitSignal {
  private val lock = ReentrantLock()
  private val changed = lock.newCondition()

  fun updateAndSignal(block: () -> Unit) {
    lock.lock()
    try {
      try {
        block()
      } finally {
        changed.signalAll()
      }
    } finally {
      lock.unlock()
    }
  }

  fun signal() {
    lock.lock()
    try {
      changed.signalAll()
    } finally {
      lock.unlock()
    }
  }

  fun awaitWhile(
    condition: () -> Boolean,
    timeoutMs: Long = 0L,
    onBeforeAwait: (() -> Unit)? = null,
  ): Boolean {
    lock.lock()
    try {
      if (timeoutMs <= 0L) {
        while (condition()) {
          onBeforeAwait?.invoke()
          if (!condition()) return true
          try {
            changed.await()
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return false
          }
        }
        return true
      }
      val timeoutNanos =
        if (timeoutMs > Long.MAX_VALUE / 1_000_000L) {
          Long.MAX_VALUE
        } else {
          timeoutMs * 1_000_000L
        }
      var remainingNanos = timeoutNanos
      while (condition()) {
        if (remainingNanos <= 0L) return false
        onBeforeAwait?.invoke()
        if (!condition()) return true
        remainingNanos =
          try {
            changed.awaitNanos(remainingNanos)
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return false
          }
      }
      return true
    } finally {
      lock.unlock()
    }
  }
}
