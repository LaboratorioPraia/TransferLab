package com.transferlab.android

import android.net.Uri
import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * PeerJS 1.5.4 signalling transport.
 *
 * This class only registers the Android peer and exchanges PeerServer signalling
 * envelopes. WebRTC negotiation/DataChannel is a separate layer and is not
 * implemented here yet.
 */
class PeerJsSignalingClient(
    private val peerId: String,
    private val listener: Listener
) {
    interface Listener {
        fun onState(state: State, detail: String? = null)
        fun onServerMessage(message: JSONObject)
    }

    enum class State { CONNECTING, REGISTERED, RECONNECTING, ID_TAKEN, ERROR, CLOSED }

    private val main = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    @Volatile private var socket: WebSocket? = null
    @Volatile private var stopped = false
    @Volatile private var registered = false
    @Volatile private var terminalFailure = false
    private var retryCount = 0
    private var reconnectTask: Runnable? = null
    private val heartbeatTask = object : Runnable {
        override fun run() {
            if (stopped || socket == null) return
            send(JSONObject().put("type", "HEARTBEAT"))
            main.postDelayed(this, 5_000)
        }
    }

    init {
        require(peerId.matches(Regex("^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$"))) {
            "O código do dispositivo não é válido para o PeerJS."
        }
    }

    fun connect() {
        if (stopped || terminalFailure) return
        if (socket != null) return
        publish(State.CONNECTING)
        val token = UUID.randomUUID().toString().replace("-", "")
        val url = Uri.parse("wss://0.peerjs.com/peerjs")
            .buildUpon()
            .appendQueryParameter("key", "peerjs")
            .appendQueryParameter("id", peerId)
            .appendQueryParameter("token", token)
            .appendQueryParameter("version", "1.5.4")
            .build()
            .toString()

        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (stopped) {
                    webSocket.close(1000, "client-stopped")
                    return
                }
                socket = webSocket
                main.removeCallbacks(heartbeatTask)
                main.postDelayed(heartbeatTask, 5_000)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val message = try { JSONObject(text) } catch (_: Exception) { return }
                when (message.optString("type")) {
                    "OPEN" -> {
                        registered = true
                        retryCount = 0
                        publish(State.REGISTERED)
                    }
                    "ID-TAKEN" -> {
                        registered = false
                        terminalFailure = true
                        socket = null
                        webSocket.close(1000, "id-taken")
                        publish(State.ID_TAKEN, "Este código já está registrado em outro aplicativo.")
                    }
                    "INVALID-KEY" -> {
                        registered = false
                        terminalFailure = true
                        publish(State.ERROR, "O servidor PeerJS recusou a chave de acesso.")
                    }
                    "ERROR" -> publish(State.ERROR, message.optJSONObject("payload")?.optString("msg"))
                    else -> main.post { listener.onServerMessage(message) }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket === webSocket) socket = null
                registered = false
                main.removeCallbacks(heartbeatTask)
                scheduleReconnect(reason.ifBlank { "Conexão de sinalização encerrada." })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket === webSocket) socket = null
                registered = false
                main.removeCallbacks(heartbeatTask)
                scheduleReconnect(t.message ?: "Falha ao conectar ao servidor PeerJS.")
            }
        })
    }

    fun send(message: JSONObject): Boolean {
        if (!registered) return false
        return socket?.send(message.toString()) == true
    }

    fun isRegistered(): Boolean = registered

    fun close() {
        stopped = true
        registered = false
        reconnectTask?.let(main::removeCallbacks)
        reconnectTask = null
        main.removeCallbacks(heartbeatTask)
        socket?.close(1000, "app-closed")
        socket = null
        publish(State.CLOSED)
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
    }

    private fun scheduleReconnect(reason: String) {
        if (stopped || terminalFailure) return
        reconnectTask?.let(main::removeCallbacks)
        val delay = min(30_000L, 1_500L * (1L shl min(retryCount, 4)))
        retryCount++
        publish(State.RECONNECTING, reason)
        val task = Runnable {
            reconnectTask = null
            if (!stopped && socket == null) connect()
        }
        reconnectTask = task
        main.postDelayed(task, delay)
    }

    private fun publish(state: State, detail: String? = null) {
        main.post { listener.onState(state, detail) }
    }
}
