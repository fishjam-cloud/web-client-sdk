package io.fishjam.example

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.HardwareBufferRenderer
import android.graphics.Paint
import android.graphics.RenderNode
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import androidx.annotation.RequiresApi
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.segmentation.Segmentation
import com.google.mlkit.vision.segmentation.SegmentationMask
import com.google.mlkit.vision.segmentation.selfie.SelfieSegmenterOptions
import io.fishjam.client.CustomVideoBufferPool
import io.fishjam.client.FishjamClient
import io.fishjam.client.MiddlewareResult
import io.fishjam.client.PooledVideoTrack
import io.fishjam.client.TrackMiddleware
import java.nio.FloatBuffer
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
private const val BLUR_DOWNSCALE = 16
private const val TAG = "CameraFilters"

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
    private val renderers: List<HardwareBufferRenderer>
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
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
            // process() runs on this thread, so it has finished. Skip close when Blur never created one.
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
        val bitmap =
            try {
                frame.toArgbBitmap(FILTER_WIDTH, FILTER_HEIGHT)
            } catch (error: Exception) {
                Log.w(TAG, "Camera frame could not be converted", error)
                frameInFlight.set(false)
                return
            }
        val rotation = frame.rotation
        handler.post { render(bitmap, rotation) }
    }

    private fun render(bitmap: Bitmap, rotation: Int) {
        if (!running.get()) {
            frameInFlight.set(false)
            return
        }
        try {
            val index = slot
            slot = (slot + 1) % renderers.size
            val content = if (filter == CameraFilter.Blur) blurredBackground(bitmap) else bitmap
            val canvas = node.beginRecording()
            canvas.drawBitmap(content, 0f, 0f, paint)
            node.endRecording()
            renderers[index].obtainRenderRequest().draw({ command -> handler.post(command) }) {
                if (running.get()) track.pushFrame(index, System.nanoTime(), rotation)
                frameInFlight.set(false)
            }
        } catch (error: Exception) {
            Log.w(TAG, "Camera frame could not be filtered", error)
            frameInFlight.set(false)
        }
    }

    /** The person stays sharp and the rest of the picture is blurred. Uses ML Kit selfie segmentation. */
    private fun blurredBackground(bitmap: Bitmap): Bitmap {
        val mask = Tasks.await(segmenter.process(InputImage.fromBitmap(bitmap, 0)))
        val small = Bitmap.createScaledBitmap(
            bitmap,
            FILTER_WIDTH / BLUR_DOWNSCALE,
            FILTER_HEIGHT / BLUR_DOWNSCALE,
            true
        )
        val blurred = Bitmap.createScaledBitmap(small, FILTER_WIDTH, FILTER_HEIGHT, true)
        val person = IntArray(FILTER_WIDTH * FILTER_HEIGHT)
        val background = IntArray(FILTER_WIDTH * FILTER_HEIGHT)
        bitmap.getPixels(person, 0, FILTER_WIDTH, 0, 0, FILTER_WIDTH, FILTER_HEIGHT)
        blurred.getPixels(background, 0, FILTER_WIDTH, 0, 0, FILTER_WIDTH, FILTER_HEIGHT)
        val confidences = mask.buffer.asFloatBuffer()
        val out = IntArray(FILTER_WIDTH * FILTER_HEIGHT)
        for (y in 0 until FILTER_HEIGHT) {
            for (x in 0 until FILTER_WIDTH) {
                val index = y * FILTER_WIDTH + x
                val confidence = maskConfidence(confidences, mask, x, y)
                out[index] = blend(person[index], background[index], (confidence * 256).toInt())
            }
        }
        return Bitmap.createBitmap(out, FILTER_WIDTH, FILTER_HEIGHT, Bitmap.Config.ARGB_8888)
    }

    private fun maskConfidence(confidences: FloatBuffer, mask: SegmentationMask, x: Int, y: Int): Float {
        val mx = (x * mask.width / FILTER_WIDTH).coerceIn(0, mask.width - 1)
        val my = (y * mask.height / FILTER_HEIGHT).coerceIn(0, mask.height - 1)
        return confidences.get(my * mask.width + mx).coerceIn(0f, 1f)
    }

    private fun blend(person: Int, background: Int, personWeight: Int): Int {
        val backgroundWeight = 256 - personWeight
        val red = (Color.red(person) * personWeight + Color.red(background) * backgroundWeight) shr 8
        val green = (Color.green(person) * personWeight + Color.green(background) * backgroundWeight) shr 8
        val blue = (Color.blue(person) * personWeight + Color.blue(background) * backgroundWeight) shr 8
        return Color.rgb(red, green, blue)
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

/**
 * Converts a camera frame to an ARGB bitmap of [width] by [height]. The frame is sampled, not scaled with a filter,
 * because the output is only a working copy for the filters.
 */
private fun VideoFrame.toArgbBitmap(width: Int, height: Int): Bitmap {
    val i420 = buffer.toI420() ?: error("Camera frame has no I420 data")
    try {
        val pixels = IntArray(width * height)
        val yPlane = i420.dataY
        val uPlane = i420.dataU
        val vPlane = i420.dataV
        for (y in 0 until height) {
            val sourceY = y * i420.height / height
            for (x in 0 until width) {
                val sourceX = x * i420.width / width
                val luma = yPlane.get(sourceY * i420.strideY + sourceX).toInt() and 0xff
                val chromaIndexU = (sourceY / 2) * i420.strideU + sourceX / 2
                val chromaIndexV = (sourceY / 2) * i420.strideV + sourceX / 2
                val blueDiff = (uPlane.get(chromaIndexU).toInt() and 0xff) - 128
                val redDiff = (vPlane.get(chromaIndexV).toInt() and 0xff) - 128
                val red = (luma + 1.402 * redDiff).toInt().coerceIn(0, 255)
                val green = (luma - 0.344 * blueDiff - 0.714 * redDiff).toInt().coerceIn(0, 255)
                val blue = (luma + 1.772 * blueDiff).toInt().coerceIn(0, 255)
                pixels[y * width + x] = Color.rgb(red, green, blue)
            }
        }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
    } finally {
        i420.release()
    }
}
