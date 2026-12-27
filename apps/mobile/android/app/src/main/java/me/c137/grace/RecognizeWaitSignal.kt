package me.c137.grace

import java.util.concurrent.locks.ReentrantLock

class RecognizeWaitSignal {
  private val lock = ReentrantLock()
  private val changed = lock.newCondition()

  fun updateAndSignal(block: () -> Unit) {
    lock.lock()
    try {
      block()
      changed.signalAll()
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

  fun awaitWhile(condition: () -> Boolean, timeoutMs: Long = 0L): Boolean {
    lock.lock()
    try {
      if (timeoutMs <= 0L) {
        while (condition()) {
          try {
            changed.await()
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return false
          }
        }
        return true
      }
      var remainingNanos = timeoutMs * 1_000_000L
      while (condition()) {
        if (remainingNanos <= 0L) return false
        remainingNanos = try {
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
