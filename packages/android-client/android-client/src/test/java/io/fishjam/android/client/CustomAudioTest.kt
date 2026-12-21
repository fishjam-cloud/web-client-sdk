package io.fishjam.android.client

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import org.webrtc.AudioTrack
import org.webrtc.MediaStreamTrack
import org.webrtc.VideoTrack
import uniffi.fishjam_core.CoreTrackKind
import uniffi.fishjam_core.CoreTrackType

@OptIn(ExperimentalCoroutinesApi::class)
class CustomAudioTest {
    @Test
    fun anAudioTrackIsSentToTheCoreAsCustomAudio() = runTest(UnconfinedTestDispatcher()) {
        val core = FakeLocalSourceCore()
        val controller = CustomSourceController(LocalSources(core, FakeLocalSourceSink()), { true }, { 1 })
        controller.set("tone", AudioTrack(1))
        assertEquals(CoreTrackKind.AUDIO, core.set.single().kind)
        assertEquals(CoreTrackType.CUSTOM_AUDIO, core.set.single().type)
    }

    @Test
    fun audioAndVideoShareTheSourceIdSpace() = runTest(UnconfinedTestDispatcher()) {
        val core = FakeLocalSourceCore()
        val controller = CustomSourceController(LocalSources(core, FakeLocalSourceSink()), { true }, { 1 })
        val audio = AudioTrack(1)
        controller.set("shared", audio)
        controller.set("shared", VideoTrack(2))
        assertEquals(listOf(CoreTrackKind.AUDIO, CoreTrackKind.VIDEO), core.set.map { it.kind })
        controller.set("shared", null)
        assertEquals(listOf("shared"), core.removed)
    }

    @Test
    fun theAudioTrackSetForASourceCanBeReadBack() = runTest(UnconfinedTestDispatcher()) {
        val controller =
            CustomSourceController(LocalSources(FakeLocalSourceCore(), FakeLocalSourceSink()), { true }, { 1 })
        val audio = AudioTrack(1)
        controller.set("tone", audio)
        assertEquals(audio, controller.track("tone"))
    }

    @Test
    fun aTrackThatIsNeitherAudioNorVideoIsRefused() = runTest(UnconfinedTestDispatcher()) {
        val core = FakeLocalSourceCore()
        val controller = CustomSourceController(LocalSources(core, FakeLocalSourceSink()), { true }, { 1 })
        try {
            controller.set("other", MediaStreamTrack(1))
            org.junit.Assert.fail("A track that is neither audio nor video must be refused")
        } catch (_: IllegalArgumentException) {
            // Expected.
        }
        assertEquals(emptyList<String>(), core.set.map { it.sourceId })
        assertEquals(null, controller.track("other"))
    }

    @Test
    fun floatSamplesBecomeLittleEndianBytes() {
        val bytes = floatSamplesToBytes(floatArrayOf(1.0f, -0.5f))
        // 1.0f is 0x3F800000 and -0.5f is 0xBF000000.
        assertArrayEquals(
            byteArrayOf(0x00, 0x00, 0x80.toByte(), 0x3F, 0x00, 0x00, 0x00, 0xBF.toByte()),
            bytes
        )
    }

    @Test
    fun shortSamplesBecomeLittleEndianBytes() {
        val bytes = shortSamplesToBytes(shortArrayOf(1, -2, 0x1234))
        assertArrayEquals(byteArrayOf(0x01, 0x00, 0xFE.toByte(), 0xFF.toByte(), 0x34, 0x12), bytes)
    }
}
