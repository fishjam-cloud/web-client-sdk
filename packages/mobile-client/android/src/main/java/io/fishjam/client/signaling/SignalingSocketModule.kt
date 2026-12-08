package io.fishjam.client.signaling

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Signaling WebSocket with a 15 s protocol ping. OkHttp closes the socket when a pong
 * does not arrive before the next ping is due.
 */
class SignalingSocketModule : Module() {
  private val sockets = ConcurrentHashMap<String, WebSocket>()
  private val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .pingInterval(PING_INTERVAL_MS, TimeUnit.MILLISECONDS)
      .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("FishjamSignalingSocket")

    Events("open", "message", "close", "error")

    Function("connect") { socketId: String, url: String ->
      closeSocket(socketId, code = 1000, reason = "replaced")

      val request = Request.Builder().url(url).build()
      val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          sendEvent("open", mapOf("socketId" to socketId))
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          sendEvent(
            "message",
            mapOf(
              "socketId" to socketId,
              "data" to Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP),
            ),
          )
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          // Signaling is binary only; ignore text frames.
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(code, reason)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(socketId, webSocket)
          sendEvent(
            "close",
            mapOf(
              "socketId" to socketId,
              "code" to code,
              "reason" to reason,
              "wasClean" to (code == 1000),
            ),
          )
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          sockets.remove(socketId, webSocket)
          sendEvent(
            "error",
            mapOf(
              "socketId" to socketId,
              "message" to (t.message ?: "WebSocket failure"),
            ),
          )
          // A failure also ends the socket; report a close without a clean code (pong timeout, network loss).
          sendEvent(
            "close",
            mapOf(
              "socketId" to socketId,
              "code" to 1006,
              "reason" to "",
              "wasClean" to false,
            ),
          )
        }
      }

      sockets[socketId] = client.newWebSocket(request, listener)
    }

    Function("send") { socketId: String, dataBase64: String ->
      val socket = sockets[socketId] ?: return@Function
      val bytes = Base64.decode(dataBase64, Base64.DEFAULT)
      socket.send(bytes.toByteString(0, bytes.size))
    }

    Function("close") { socketId: String, code: Int?, reason: String? ->
      closeSocket(socketId, code ?: 1000, reason ?: "")
    }

    OnDestroy {
      sockets.keys.toList().forEach { closeSocket(it, 1000, "module destroyed") }
    }
  }

  private fun closeSocket(socketId: String, code: Int, reason: String) {
    val socket = sockets.remove(socketId) ?: return
    socket.close(code, reason)
  }

  companion object {
    private const val PING_INTERVAL_MS = 15_000L
    private const val CONNECT_TIMEOUT_MS = 10_000L
  }
}
