package io.fishjam.example

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.media.ImageReader
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import androidx.annotation.RequiresApi
import io.fishjam.android.client.ForwardVideoTrack

/**
 * Plays a bundled video onto an [ImageReader] and forwards each frame.
 * [MediaPlayer] keeps the file's frame rate. Requires API 28.
 */
@RequiresApi(28)
class VideoFileSource(
    context: Context,
    private val track: ForwardVideoTrack
) {
    private val asset = context.applicationContext.assets
    private val thread = HandlerThread("fishjam-video-file")
    private val handler: Handler
    private var player: MediaPlayer? = null
    private var reader: ImageReader? = null
    private var running = false

    init {
        thread.start()
        handler = Handler(thread.looper)
    }

    fun start() {
        running = true
        handler.post { startOnThread() }
    }

    suspend fun stop() {
        if (!running && player == null) return
        running = false
        handler.post {
            releasePlayer()
            thread.quitSafely()
        }
        track.stop()
    }

    private fun startOnThread() {
        if (!running) return
        val opened = asset.openFd("sample.mp4")
        try {
            val (width, height) = videoSize(opened)
            val reader = newReader(width, height)
            reader.setOnImageAvailableListener({ imageReader -> onImage(imageReader) }, handler)
            val player = MediaPlayer()
            player.setDataSource(opened.fileDescriptor, opened.startOffset, opened.length)
            player.setSurface(reader.surface)
            player.isLooping = true
            player.prepare()
            player.setVolume(0f, 0f)
            this.reader = reader
            this.player = player
            if (running) player.start()
        } finally {
            opened.close()
        }
    }

    private fun videoSize(opened: AssetFileDescriptor): Pair<Int, Int> {
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(opened.fileDescriptor, opened.startOffset, opened.length)
            val width = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
            val height = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
            check(width > 0 && height > 0) { "sample video has no size" }
            return width to height
        } finally {
            retriever.release()
        }
    }

    private fun newReader(width: Int, height: Int): ImageReader {
        if (Build.VERSION.SDK_INT >= 29) {
            return ImageReader.newInstance(
                width,
                height,
                android.graphics.ImageFormat.PRIVATE,
                3,
                android.hardware.HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE
            )
        }
        return ImageReader.newInstance(width, height, android.graphics.ImageFormat.PRIVATE, 3)
    }

    private fun onImage(imageReader: ImageReader) {
        val image = imageReader.acquireLatestImage() ?: return
        try {
            if (!running) return
            val buffer = image.hardwareBuffer ?: return
            try {
                track.forwardFrame(buffer)
            } finally {
                buffer.close()
            }
        } finally {
            image.close()
        }
    }

    private fun releasePlayer() {
        val current = player
        player = null
        runCatching { current?.setSurface(null) }
        runCatching { current?.release() }
        reader?.setOnImageAvailableListener(null, null)
        val surface: Surface? = reader?.surface
        runCatching { reader?.close() }
        runCatching { surface?.release() }
        reader = null
    }
}
