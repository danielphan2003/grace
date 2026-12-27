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
  private enum class SessionState {
    IDLE,
    LISTENING,
    PAUSED,
  }

  @Test
  fun idleWaitDoesNotPollAndRewaitsAfterSpuriousSignal() {
    val signal = RecognizeWaitSignal()
    val shouldWait = AtomicBoolean(true)
    val checks = AtomicInteger(0)
    val awaits = AtomicInteger(0)
    val firstAwait = CountDownLatch(1)
    val secondAwait = CountDownLatch(1)
    val result = AtomicBoolean(false)
    val worker = Thread {
      result.set(
        signal.awaitWhile(
          condition = {
            checks.incrementAndGet()
            shouldWait.get()
          },
          timeoutMs = 0L,
          onBeforeAwait = {
            when (awaits.incrementAndGet()) {
              1 -> firstAwait.countDown()
              2 -> secondAwait.countDown()
            }
          },
        ),
      )
    }

    worker.start()
    assertTrue(firstAwait.await(1, TimeUnit.SECONDS))
    assertTrue(checks.get() <= 3)
    signal.signal()
    assertTrue(secondAwait.await(1, TimeUnit.SECONDS))
    shouldWait.set(false)
    signal.signal()
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertTrue(result.get())
    assertTrue(checks.get() >= 3)
    assertTrue(checks.get() <= 5)
    assertTrue(awaits.get() >= 2)
    assertTrue(awaits.get() <= 4)
  }

  @Test
  fun timedWaitReturnsAtDeadlineAndImmediateConditionSkipsWaiting() {
    val signal = RecognizeWaitSignal()
    val enteredAwait = CountDownLatch(1)
    val result = AtomicBoolean(true)
    val checks = AtomicInteger(0)
    val worker = Thread {
      result.set(
        signal.awaitWhile(
          condition = {
            checks.incrementAndGet()
            true
          },
          timeoutMs = 1L,
          onBeforeAwait = { enteredAwait.countDown() },
        ),
      )
    }

    worker.start()
    assertTrue(enteredAwait.await(1, TimeUnit.SECONDS))
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertFalse(result.get())
    assertTrue(checks.get() >= 2)
    assertTrue(checks.get() <= 4)
    assertTrue(signal.awaitWhile({ false }, timeoutMs = 2_000L))
    assertTrue(signal.awaitWhile({ false }, timeoutMs = Long.MAX_VALUE))
  }

  @Test
  fun stateChangeWakesWaiterBeforeDeadlineAndMultipleWaitersAllWake() {
    val signal = RecognizeWaitSignal()
    val state = AtomicInteger(SessionState.PAUSED.ordinal)
    val waiterCount = 3
    val entered = CountDownLatch(waiterCount)
    val results = Array(waiterCount) { AtomicBoolean(false) }
    val checks = Array(waiterCount) { AtomicInteger(0) }
    val threads = (0 until waiterCount).map { index ->
      val firstWait = AtomicBoolean(true)
      Thread {
        results[index].set(
          signal.awaitWhile(
            condition = {
              checks[index].incrementAndGet()
              state.get() == SessionState.PAUSED.ordinal
            },
            timeoutMs = 5_000L,
            onBeforeAwait = {
              if (firstWait.getAndSet(false)) entered.countDown()
            },
          ),
        )
      }
    }

    threads.forEach { it.start() }
    assertTrue(entered.await(1, TimeUnit.SECONDS))
    signal.updateAndSignal { state.set(SessionState.LISTENING.ordinal) }
    threads.forEach { thread ->
      thread.join(1_000)
      assertFalse(thread.isAlive)
    }

    for (index in 0 until waiterCount) {
      assertTrue(results[index].get())
      assertTrue(checks[index].get() >= 2)
      assertTrue(checks[index].get() <= 4)
    }
  }

  @Test
  fun pauseAndShutdownTransitionsWakeWaitingWorker() {
    val signal = RecognizeWaitSignal()
    val state = AtomicInteger(SessionState.PAUSED.ordinal)
    val entered = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val result = AtomicBoolean(false)
    val worker = Thread {
      val ok = signal.awaitWhile(
        condition = { state.get() == SessionState.PAUSED.ordinal },
        timeoutMs = 0L,
        onBeforeAwait = { entered.countDown() },
      )
      result.set(ok)
      exited.countDown()
    }

    worker.start()
    assertTrue(entered.await(1, TimeUnit.SECONDS))
    signal.updateAndSignal { state.set(SessionState.IDLE.ordinal) }
    assertTrue(exited.await(1, TimeUnit.SECONDS))
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertTrue(result.get())
  }

  @Test
  fun interruptUnblocksTimedWaitAndPreservesInterruptStatus() {
    val signal = RecognizeWaitSignal()
    val entered = CountDownLatch(1)
    val result = AtomicBoolean(true)
    val interruptedFlag = AtomicBoolean(false)
    val worker = Thread {
      result.set(
        signal.awaitWhile(
          condition = { true },
          timeoutMs = Long.MAX_VALUE,
          onBeforeAwait = { entered.countDown() },
        ),
      )
      interruptedFlag.set(Thread.currentThread().isInterrupted)
    }

    worker.start()
    assertTrue(entered.await(1, TimeUnit.SECONDS))
    worker.interrupt()
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertFalse(result.get())
    assertTrue(interruptedFlag.get())
  }

  @Test
  fun nestedUpdateAndSignalIsReentrant() {
    val signal = RecognizeWaitSignal()
    val state = AtomicInteger(0)

    signal.updateAndSignal {
      signal.updateAndSignal { state.set(1) }
      state.set(state.get() + 1)
    }

    assertEquals(2, state.get())
  }

  @Test
  fun updateAndSignalWakesWaiterEvenWhenBlockThrows() {
    val signal = RecognizeWaitSignal()
    val state = AtomicInteger(SessionState.PAUSED.ordinal)
    val entered = CountDownLatch(1)
    val exited = CountDownLatch(1)
    val result = AtomicBoolean(false)
    val worker = Thread {
      result.set(
        signal.awaitWhile(
          condition = { state.get() == SessionState.PAUSED.ordinal },
          timeoutMs = 0L,
          onBeforeAwait = { entered.countDown() },
        ),
      )
      exited.countDown()
    }

    worker.start()
    assertTrue(entered.await(1, TimeUnit.SECONDS))
    var threw = false
    try {
      signal.updateAndSignal {
        state.set(SessionState.LISTENING.ordinal)
        throw IllegalStateException("boom")
      }
    } catch (_: IllegalStateException) {
      threw = true
    }
    assertTrue(threw)
    assertTrue(exited.await(1, TimeUnit.SECONDS))
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertTrue(result.get())
  }

  @Test
  fun reentrantConditionChangeBeforeAwaitDoesNotLoseWakeup() {
    val signal = RecognizeWaitSignal()
    val state = AtomicInteger(SessionState.PAUSED.ordinal)
    val awaits = AtomicInteger(0)
    val entered = CountDownLatch(1)
    val result = AtomicBoolean(false)
    val worker = Thread {
      result.set(
        signal.awaitWhile(
          condition = { state.get() == SessionState.PAUSED.ordinal },
          timeoutMs = 0L,
          onBeforeAwait = {
            awaits.incrementAndGet()
            signal.updateAndSignal { state.set(SessionState.LISTENING.ordinal) }
            entered.countDown()
          },
        ),
      )
    }

    worker.start()
    assertTrue(entered.await(1, TimeUnit.SECONDS))
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertTrue(result.get())
    assertEquals(1, awaits.get())
  }

  @Test
  fun preInterruptedWaitReturnsFalseAndPreservesInterruptStatus() {
    val signal = RecognizeWaitSignal()
    val result = AtomicBoolean(true)
    val interruptedFlag = AtomicBoolean(false)
    val worker = Thread {
      Thread.currentThread().interrupt()
      result.set(
        signal.awaitWhile(
          condition = { true },
          timeoutMs = Long.MAX_VALUE,
        ),
      )
      interruptedFlag.set(Thread.currentThread().isInterrupted)
    }

    worker.start()
    worker.join(1_000)

    assertFalse(worker.isAlive)
    assertFalse(result.get())
    assertTrue(interruptedFlag.get())
  }
}
