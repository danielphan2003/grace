package me.c137.grace

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RecognizeWaitSignalTest {
  @Test
  fun idleWaitDoesNotPollUntilSignaled() {
    val signal = RecognizeWaitSignal()
    val shouldWait = AtomicBoolean(true)
    val checks = AtomicInteger(0)
    val enteredWait = CountDownLatch(1)
    val worker = Thread {
      signal.awaitWhile(
        condition = {
          if (checks.incrementAndGet() == 1) enteredWait.countDown()
          shouldWait.get()
        },
        timeoutMs = 2_000L,
      )
    }

    worker.start()
    assertTrue(enteredWait.await(1, TimeUnit.SECONDS))
    Thread.sleep(350)
    assertEquals(1, checks.get())
    shouldWait.set(false)
    signal.signal()
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertEquals(2, checks.get())
  }

  @Test
  fun timedWaitReturnsAtDeadlineAndImmediateConditionSkipsWaiting() {
    val signal = RecognizeWaitSignal()

    assertTrue(signal.awaitWhile({ false }, timeoutMs = 2_000L))
    assertFalse(signal.awaitWhile({ true }, timeoutMs = 50L))
  }
}
