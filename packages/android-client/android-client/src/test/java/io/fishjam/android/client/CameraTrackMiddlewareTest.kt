package io.fishjam.android.client

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeTrack(val name: String)

class CameraTrackMiddlewareTest {
    private val events = mutableListOf<String>()
    private val raw = FakeTrack("raw")
    private val publish: suspend (FakeTrack) -> Unit = { track -> events += "publish:${track.name}" }

    private fun middleware(name: String): suspend (FakeTrack) -> MiddlewareOutput<FakeTrack> = {
        MiddlewareOutput(FakeTrack(name)) { events += "clear:$name" }
    }

    @Test
    fun publishesTheOutputInsteadOfTheRawTrack() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        sut.update(middleware("blur"), raw, publish)
        assertEquals(listOf("publish:blur"), events)
    }

    @Test
    fun withoutACameraOnlyTheOldOutputIsCleared() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        sut.update(middleware("blur"), raw, publish)
        sut.update(middleware("gray"), null, publish)
        assertEquals(listOf("publish:blur", "clear:blur"), events)
    }

    @Test
    fun releaseRunsTheCleanupOnce() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        sut.update(middleware("blur"), raw, publish)
        sut.release()
        sut.release()
        assertEquals(listOf("publish:blur", "clear:blur"), events)
    }

    @Test
    fun replacingPublishesTheNewTrackBeforeClearingTheOld() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        sut.update(middleware("blur"), raw, publish)
        sut.update(middleware("gray"), raw, publish)
        assertEquals(listOf("publish:blur", "publish:gray", "clear:blur"), events)
    }

    @Test
    fun aSlowMiddlewareReplacedWhileRunningIsClearedWhenItFinishes() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        val gate = CompletableDeferred<Unit>()
        val slow: suspend (FakeTrack) -> MiddlewareOutput<FakeTrack> = {
            gate.await()
            MiddlewareOutput(FakeTrack("slow")) { events += "clear:slow" }
        }
        val slowUpdate = async { sut.update(slow, raw, publish) }
        yield()
        sut.update(middleware("fast"), raw, publish)
        gate.complete(Unit)
        slowUpdate.await()
        assertEquals(listOf("publish:fast", "clear:slow"), events)
    }

    @Test
    fun aSlowMiddlewareReleasedWhileRunningIsClearedWhenItFinishes() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        val gate = CompletableDeferred<Unit>()
        val slow: suspend (FakeTrack) -> MiddlewareOutput<FakeTrack> = {
            gate.await()
            MiddlewareOutput(FakeTrack("slow")) { events += "clear:slow" }
        }
        val slowUpdate = async { sut.update(slow, raw, publish) }
        yield()
        sut.release()
        gate.complete(Unit)
        slowUpdate.await()
        assertEquals(listOf("clear:slow"), events)
    }

    @Test
    fun aMiddlewareThatThrowsKeepsTheOldOutput() = runTest {
        val sut = CameraTrackMiddleware<FakeTrack>()
        sut.update(middleware("blur"), raw, publish)
        val failing: suspend (FakeTrack) -> MiddlewareOutput<FakeTrack> = { throw IllegalStateException("boom") }
        val result = runCatching { sut.update(failing, raw, publish) }
        assertTrue(result.exceptionOrNull() is IllegalStateException)
        sut.release()
        assertEquals(listOf("publish:blur", "clear:blur"), events)
    }
}
