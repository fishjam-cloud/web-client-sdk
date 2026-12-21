package io.fishjam.android.client

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FishjamLogTest {
    @After
    fun reset() {
        FishjamLog.enabled = false
        FishjamLog.stopRecording()
    }

    @Test
    fun disabledWritesNothing() {
        val lines = FishjamLog.startRecording()
        FishjamLog.enabled = false
        FishjamLog.e("Fishjam", "hidden", IllegalStateException("nope"))
        assertTrue(lines.isEmpty())
    }

    @Test
    fun enabledWritesTheLine() {
        val lines = FishjamLog.startRecording()
        FishjamLog.enabled = true
        FishjamLog.w("Fishjam", "shown")
        assertEquals(listOf("${android.util.Log.WARN} Fishjam shown"), lines)
    }
}
