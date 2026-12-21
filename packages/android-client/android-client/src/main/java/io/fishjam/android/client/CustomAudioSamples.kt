package io.fishjam.android.client

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Little-endian bytes of [samples], as the core takes them. The core clamps values to -1 to 1. */
internal fun floatSamplesToBytes(samples: FloatArray): ByteArray {
    val buffer = ByteBuffer.allocate(samples.size * Float.SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    buffer.asFloatBuffer().put(samples)
    return buffer.array()
}

/** Little-endian bytes of [samples], as the core takes them. */
internal fun shortSamplesToBytes(samples: ShortArray): ByteArray {
    val buffer = ByteBuffer.allocate(samples.size * Short.SIZE_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    buffer.asShortBuffer().put(samples)
    return buffer.array()
}
