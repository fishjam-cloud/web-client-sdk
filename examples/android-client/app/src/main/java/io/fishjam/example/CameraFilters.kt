package io.fishjam.example

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.HardwareBufferRenderer
import android.graphics.Paint
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import androidx.annotation.RequiresApi
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.segmentation.Segmentation
import com.google.mlkit.vision.segmentation.SegmentationMask
import com.google.mlkit.vision.segmentation.selfie.SelfieSegmenterOptions
import io.fishjam.android.client.CustomVideoBufferPool
import io.fishjam.android.client.FishjamClient
import io.fishjam.android.client.MiddlewareResult
import io.fishjam.android.client.PooledVideoTrack
import io.fishjam.android.client.TrackMiddleware
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.runBlocking
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import org.webrtc.VideoTrack

/** The camera filters the example offers. */
enum class CameraFilter(val label: String) {
    Blur("Blur background"),
    Grayscale("Grayscale"),
    Sepia("Sepia")
}

private const val FILTER_WIDTH = 640
private const val FILTER_HEIGHT = 360
private const val BLUR_RADIUS = 16f
private const val CHROMA_WIDTH = FILTER_WIDTH / 2
private const val CHROMA_HEIGHT = FILTER_HEIGHT / 2
private const val TAG = "CameraFilters"

/**
 * YUV to RGB on the GPU, using the same coefficients the filters used to apply per pixel.
 * Each plane is an alpha bitmap, so the sample value is in `a`. U and V are half resolution.
 */
private fun colorShader(source: String, preamble: String, coverage: String): String = """
    uniform shader yPlane;
    uniform shader uPlane;
    uniform shader vPlane;
    $preamble
    half4 main(float2 coord) {
        float2 src = $source;
        float y = yPlane.eval(src).a * 255.0;
        float u = uPlane.eval(src * 0.5).a * 255.0 - 128.0;
        float v = vPlane.eval(src * 0.5).a * 255.0 - 128.0;
        float red = clamp(y + 1.402 * v, 0.0, 255.0) / 255.0;
        float green = clamp(y - 0.344 * u - 0.714 * v, 0.0, 255.0) / 255.0;
        float blue = clamp(y + 1.772 * u, 0.0, 255.0) / 255.0;
        float coverage = $coverage;
        return half4(red * coverage, green * coverage, blue * coverage, coverage);
    }
""".trimIndent()

private val FULL_SHADER = colorShader(source = "coord", preamble = "", coverage = "1.0")
private val PERSON_SHADER =
    colorShader(
        source = "coord",
        preamble = "uniform shader maskPlane;",
        coverage = "clamp(maskPlane.eval(coord).a, 0.0, 1.0)"
    )

/**
 * The middleware for [filter]. The camera is read frame by frame, filtered, and drawn into the buffers of a
 * custom video track. Requires Android 14 or newer, because the drawing uses `HardwareBufferRenderer`.
 */
@RequiresApi(34)
fun cameraFilterMiddleware(client: FishjamClient, filter: CameraFilter): TrackMiddleware = { camera ->
    val pool = client.createCustomVideoBufferPool(FILTER_WIDTH, FILTER_HEIGHT, 3)
    val pooled = client.createCustomVideoTrack(pool)
    val processor = CameraFilterProcessor(filter, pool, pooled)
    processor.start(camera)
    MiddlewareResult(pooled.track) { processor.stop(camera) }
}

@RequiresApi(34)
private class CameraFilterProcessor(
    private val filter: CameraFilter,
    private val pool: CustomVideoBufferPool,
    private val track: PooledVideoTrack
) : VideoSink {
    private val thread = HandlerThread("fishjam-camera-filter")
    private val handler: Handler
    private val node = RenderNode("camera-filter")
    private val blurNode = RenderNode("camera-filter-blur")
    private val renderers: List<HardwareBufferRenderer>
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val yuvShader = RuntimeShader(FULL_SHADER)
    private val personShader = RuntimeShader(PERSON_SHADER)
    private val yBitmap = Bitmap.createBitmap(FILTER_WIDTH, FILTER_HEIGHT, Bitmap.Config.ALPHA_8)
    private val uBitmap = Bitmap.createBitmap(CHROMA_WIDTH, CHROMA_HEIGHT, Bitmap.Config.ALPHA_8)
    private val vBitmap = Bitmap.createBitmap(CHROMA_WIDTH, CHROMA_HEIGHT, Bitmap.Config.ALPHA_8)
    private val maskBitmap = Bitmap.createBitmap(FILTER_WIDTH, FILTER_HEIGHT, Bitmap.Config.ALPHA_8)
    private val yPlaneBytes = ByteArray(FILTER_WIDTH * FILTER_HEIGHT)
    private val uPlaneBytes = ByteArray(CHROMA_WIDTH * CHROMA_HEIGHT)
    private val vPlaneBytes = ByteArray(CHROMA_WIDTH * CHROMA_HEIGHT)
    private val maskBytes = ByteArray(FILTER_WIDTH * FILTER_HEIGHT)
    private val segmentPixels = IntArray(FILTER_WIDTH * FILTER_HEIGHT)
    private val segmentBitmap = Bitmap.createBitmap(FILTER_WIDTH, FILTER_HEIGHT, Bitmap.Config.ARGB_8888)
    private var ySource = ByteArray(0)
    private var uSource = ByteArray(0)
    private var vSource = ByteArray(0)
    private val maskSlots =
        arrayOf(FloatArray(FILTER_WIDTH * FILTER_HEIGHT), FloatArray(FILTER_WIDTH * FILTER_HEIGHT))
    private var publishedSlot = 0
    private var maskWidth = FILTER_WIDTH
    private var maskHeight = FILTER_HEIGHT
    private var maskDirty = false
    private var maskReady = false
    private var segmentBusy = false
    private val segmenterLazy = lazy {
        Segmentation.getClient(
            SelfieSegmenterOptions.Builder()
                .setDetectorMode(SelfieSegmenterOptions.STREAM_MODE)
                .enableRawSizeMask()
                .build()
        )
    }
    private val segmenter by segmenterLazy
    private val running = AtomicBoolean(false)
    private val frameInFlight = AtomicBoolean(false)
    private var slot = 0

    init {
        thread.start()
        handler = Handler(thread.looper)
        node.setPosition(0, 0, FILTER_WIDTH, FILTER_HEIGHT)
        blurNode.setPosition(0, 0, FILTER_WIDTH, FILTER_HEIGHT)
        blurNode.setRenderEffect(RenderEffect.createBlurEffect(BLUR_RADIUS, BLUR_RADIUS, Shader.TileMode.CLAMP))
        renderers = pool.buffers.map { buffer ->
            HardwareBufferRenderer(buffer.buffer).also { renderer -> renderer.setContentRoot(node) }
        }
        paint.colorFilter = when (filter) {
            CameraFilter.Grayscale -> ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })
            CameraFilter.Sepia -> ColorMatrixColorFilter(SEPIA)
            CameraFilter.Blur -> null
        }
    }

    fun start(camera: VideoTrack) {
        running.set(true)
        camera.addSink(this)
    }

    /** Called on the main thread from the middleware cleanup. The camera stops sending frames to this filter. */
    fun stop(camera: VideoTrack) {
        camera.removeSink(this)
        running.set(false)
        handler.post {
            // Work posted before this has finished. Skip close when Blur never created a segmenter.
            if (segmenterLazy.isInitialized()) {
                runCatching { segmenter.close() }
            }
            renderers.forEach { renderer -> runCatching { renderer.close() } }
            runBlocking { track.stop() }
            runCatching { pool.dispose() }
            thread.quitSafely()
        }
    }

    override fun onFrame(frame: VideoFrame) {
        if (!running.get() || !frameInFlight.compareAndSet(false, true)) return
        frame.retain()
        val rotation = frame.rotation
        handler.post {
            try {
                render(frame, rotation)
            } catch (error: Exception) {
                Log.w(TAG, "Camera frame could not be filtered", error)
                frameInFlight.set(false)
            } finally {
                frame.release()
            }
        }
    }

    private fun render(frame: VideoFrame, rotation: Int) {
        if (!running.get()) {
            frameInFlight.set(false)
            return
        }
        val i420 = frame.buffer.toI420() ?: error("Camera frame has no I420 data")
        try {
            fillPlanes(i420)
        } finally {
            i420.release()
        }
        val index = slot
        slot = (slot + 1) % renderers.size
        if (filter == CameraFilter.Blur) recordBlur() else recordColor()
        renderers[index].obtainRenderRequest().draw({ command -> handler.post(command) }) {
            if (running.get()) track.pushFrame(index, System.nanoTime(), rotation)
            frameInFlight.set(false)
        }
    }

    private fun recordColor() {
        bindPlanes(yuvShader)
        paint.shader = yuvShader
        val canvas = node.beginRecording()
        canvas.drawRect(0f, 0f, FILTER_WIDTH.toFloat(), FILTER_HEIGHT.toFloat(), paint)
        node.endRecording()
    }

    /**
     * The person stays sharp and the rest of the picture is blurred. Uses ML Kit selfie segmentation.
     * The mask from the previous frame is drawn now, and the next mask is started without waiting for it.
     */
    private fun recordBlur() {
        if (maskDirty) {
            writeMaskBytes()
            maskBitmap.uploadAlpha(maskBytes)
            maskDirty = false
            maskReady = true
        }
        if (!maskReady) {
            recordColor()
            startSegment()
            return
        }
        bindPlanes(yuvShader)
        paint.shader = yuvShader
        val blurCanvas = blurNode.beginRecording()
        blurCanvas.drawRect(0f, 0f, FILTER_WIDTH.toFloat(), FILTER_HEIGHT.toFloat(), paint)
        blurNode.endRecording()
        bindPlanes(personShader)
        personShader.setInputShader("maskPlane", bitmapShader(maskBitmap))
        paint.shader = personShader
        val canvas = node.beginRecording()
        canvas.drawRenderNode(blurNode)
        canvas.drawRect(0f, 0f, FILTER_WIDTH.toFloat(), FILTER_HEIGHT.toFloat(), paint)
        node.endRecording()
        startSegment()
    }

    private fun bindPlanes(shader: RuntimeShader) {
        shader.setInputShader("yPlane", bitmapShader(yBitmap))
        shader.setInputShader("uPlane", bitmapShader(uBitmap))
        shader.setInputShader("vPlane", bitmapShader(vBitmap))
    }

    private fun fillPlanes(i420: VideoFrame.I420Buffer) {
        val yBytes = planeBytes(i420.dataY, ySource).also { ySource = it }
        val uBytes = planeBytes(i420.dataU, uSource).also { uSource = it }
        val vBytes = planeBytes(i420.dataV, vSource).also { vSource = it }
        val srcWidth = i420.width
        val srcHeight = i420.height
        if (srcWidth == 0 || srcHeight == 0) error("Camera frame has no size")
        var chroma = 0
        for (y in 0 until FILTER_HEIGHT) {
            val sourceY = y * srcHeight / FILTER_HEIGHT
            val yRow = sourceY * i420.strideY
            val uRow = (sourceY / 2) * i420.strideU
            val vRow = (sourceY / 2) * i420.strideV
            val dstRow = y * FILTER_WIDTH
            for (x in 0 until FILTER_WIDTH) {
                val sourceX = x * srcWidth / FILTER_WIDTH
                yPlaneBytes[dstRow + x] = yBytes.at(yRow + sourceX)
                if (y % 2 == 0 && x % 2 == 0) {
                    val chromaX = sourceX / 2
                    uPlaneBytes[chroma] = uBytes.at(uRow + chromaX)
                    vPlaneBytes[chroma] = vBytes.at(vRow + chromaX)
                    chroma++
                }
            }
        }
        yBitmap.uploadAlpha(yPlaneBytes)
        uBitmap.uploadAlpha(uPlaneBytes)
        vBitmap.uploadAlpha(vPlaneBytes)
    }

    /**
     * Asks ML Kit for a person mask and returns without waiting.
     * The bitmap stays untouched until this request finishes, so the next frame can still be drawn.
     */
    private fun startSegment() {
        if (segmentBusy || !running.get()) return
        segmentBusy = true
        val writeSlot = 1 - publishedSlot
        fillSegmentBitmap()
        val image = InputImage.fromBitmap(segmentBitmap, 0)
        segmenter.process(image).addOnCompleteListener { task ->
            if (!task.isSuccessful) {
                Log.w(TAG, "Camera frame could not be segmented", task.exception)
            }
            val width = if (task.isSuccessful) task.result.width else 0
            val height = if (task.isSuccessful) task.result.height else 0
            val copied = task.isSuccessful && runCatching { copyMask(task.result, writeSlot) }.isSuccess
            handler.post {
                segmentBusy = false
                if (copied && running.get()) {
                    publishedSlot = writeSlot
                    maskWidth = width
                    maskHeight = height
                    maskDirty = true
                }
            }
        }
    }

    /** The same color conversion the blur used before, reading the plane bytes already copied for the GPU. */
    private fun fillSegmentBitmap() {
        for (y in 0 until FILTER_HEIGHT) {
            val row = y * FILTER_WIDTH
            val chromaRow = (y / 2) * CHROMA_WIDTH
            for (x in 0 until FILTER_WIDTH) {
                val luma = yPlaneBytes[row + x].toInt() and 0xff
                val chroma = chromaRow + x / 2
                val u = (uPlaneBytes[chroma].toInt() and 0xff) - 128
                val v = (vPlaneBytes[chroma].toInt() and 0xff) - 128
                val red = (luma + 1.402f * v).toInt().coerceIn(0, 255)
                val green = (luma - 0.344f * u - 0.714f * v).toInt().coerceIn(0, 255)
                val blue = (luma + 1.772f * u).toInt().coerceIn(0, 255)
                segmentPixels[row + x] = Color.rgb(red, green, blue)
            }
        }
        segmentBitmap.setPixels(segmentPixels, 0, FILTER_WIDTH, 0, 0, FILTER_WIDTH, FILTER_HEIGHT)
    }

    private fun copyMask(mask: SegmentationMask, slot: Int) {
        val floats = mask.buffer.asFloatBuffer().duplicate()
        floats.rewind()
        val needed = floats.remaining()
        val dest = if (maskSlots[slot].size == needed) maskSlots[slot] else FloatArray(needed)
        floats.get(dest)
        maskSlots[slot] = dest
    }

    private fun writeMaskBytes() {
        val confidences = maskSlots[publishedSlot]
        if (maskWidth == FILTER_WIDTH && maskHeight == FILTER_HEIGHT && confidences.size >= maskBytes.size) {
            for (index in maskBytes.indices) {
                var confidence = confidences[index]
                if (confidence < 0f) confidence = 0f else if (confidence > 1f) confidence = 1f
                maskBytes[index] = (confidence * 255f).toInt().toByte()
            }
            return
        }
        for (y in 0 until FILTER_HEIGHT) {
            val maskY = (y * maskHeight / FILTER_HEIGHT).coerceIn(0, maskHeight - 1)
            val row = maskY * maskWidth
            for (x in 0 until FILTER_WIDTH) {
                val maskX = (x * maskWidth / FILTER_WIDTH).coerceIn(0, maskWidth - 1)
                val index = row + maskX
                var confidence = if (index in confidences.indices) confidences[index] else 0f
                if (confidence < 0f) confidence = 0f else if (confidence > 1f) confidence = 1f
                maskBytes[y * FILTER_WIDTH + x] = (confidence * 255f).toInt().toByte()
            }
        }
    }

    private companion object {
        val SEPIA =
            ColorMatrix(
                floatArrayOf(
                    0.393f, 0.769f, 0.189f, 0f, 0f,
                    0.349f, 0.686f, 0.168f, 0f, 0f,
                    0.272f, 0.534f, 0.131f, 0f, 0f,
                    0f, 0f, 0f, 1f, 0f
                )
            )
    }
}

private fun planeBytes(plane: ByteBuffer, current: ByteArray): ByteArray {
    val copy = plane.duplicate()
    copy.rewind()
    val out = if (current.size == copy.remaining()) current else ByteArray(copy.remaining())
    copy.get(out)
    return out
}

private fun ByteArray.at(index: Int): Byte = if (index in indices) this[index] else 0

private fun bitmapShader(bitmap: Bitmap): BitmapShader =
    BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)

private fun Bitmap.uploadAlpha(pixels: ByteArray) {
    val rowBytes = this.rowBytes
    val buffer =
        if (rowBytes == width) {
            ByteBuffer.wrap(pixels)
        } else {
            val padded = ByteBuffer.allocate(rowBytes * height)
            for (y in 0 until height) {
                padded.position(y * rowBytes)
                padded.put(pixels, y * width, width)
            }
            padded
        }
    buffer.rewind()
    copyPixelsFromBuffer(buffer)
}
