package com.transferlab.android

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.MediaStream
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Native WebRTC DataChannel negotiation compatible with PeerJS 1.5.x.
 * File-transfer messages are deliberately not enabled until the SAF/storage
 * receiver and checksum pipeline are implemented.
 */
class PeerJsWebRtcManager(
    context: Context,
    private val localPeerId: String,
    private val localName: String,
    private val signaling: PeerJsSignalingClient,
    private val listener: Listener
) {
    interface Listener {
        fun onStatus(message: String)
        fun onPeerConnected(peerId: String, peerName: String)
        fun onPeerDisconnected(peerId: String)
    }

    private data class Session(
        val peerId: String,
        val connectionId: String,
        val peerConnection: PeerConnection,
        var dataChannel: DataChannel? = null,
        val pendingCandidates: CopyOnWriteArrayList<IceCandidate> = CopyOnWriteArrayList(),
        var remoteName: String = peerId,
        var authenticatedHello: Boolean = false
    ) {
        @Volatile var remoteDescriptionReady: Boolean = false
        @Volatile var closed: Boolean = false
    }

    private val sessions = ConcurrentHashMap<String, Session>()
    private val earlyCandidates = ConcurrentHashMap<String, CopyOnWriteArrayList<IceCandidate>>
    private val factory: PeerConnectionFactory

    init {
        synchronized(PeerJsWebRtcManager::class.java) {
            if (!factoryInitialized) {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                        .createInitializationOptions()
                )
                factoryInitialized = true
            }
        }
        factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
    }

    fun connectTo(remotePeerId: String) {
        val target = remotePeerId.trim()
        require(target.isNotEmpty()) { "Informe o código do computador de destino." }
        require(target != localPeerId) { "Este é o código deste aparelho." }
        check(signaling.isRegistered()) { "A sinalização ainda não está conectada." }
        val connectionId = "dc_" + UUID.randomUUID().toString().replace("-", "")
        val session = createSession(target, connectionId)
        val init = DataChannel.Init().apply { ordered = true }
        val channel = session.peerConnection.createDataChannel(connectionId, init)
            ?: throw IllegalStateException("Não foi possível criar o canal de dados.")
        attachDataChannel(session, channel)
        val constraints = MediaConstraints()
        session.peerConnection.createOffer(object : SdpObserver {
            override fun onCreateSuccess(description: SessionDescription?) {
                if (description == null) {
                    listener.onStatus("Falha ao criar a oferta WebRTC.")
                    closeSession(session)
                    return
                }
                session.peerConnection.setLocalDescription(object : SdpObserver {
                    override fun onSetSuccess() {
                        val sdp = JSONObject()
                            .put("type", "offer")
                            .put("sdp", description.description)
                        val payload = JSONObject()
                            .put("sdp", sdp)
                            .put("type", "data")
                            .put("connectionId", connectionId)
                            .put("metadata", JSONObject().put("initiatorId", localPeerId))
                            .put("label", connectionId)
                            .put("reliable", true)
                            .put("serialization", "json")
                        sendSignal("OFFER", target, payload)
                    }
                    override fun onSetFailure(error: String?) {
                        listener.onStatus("Falha ao preparar a oferta WebRTC: $error")
                        closeSession(session)
                    }
                    override fun onCreateFailure(error: String?) {}
                    override fun onCreateSuccess(description: SessionDescription?) {}
                }, description)
            }
            override fun onSetSuccess() {}
            override fun onCreateFailure(error: String?) {
                listener.onStatus("Falha ao criar conexão: $error")
                closeSession(session)
            }
            override fun onSetFailure(error: String?) {}
        }, constraints)
        listener.onStatus("Negociando canal direto com $target…")
    }

    fun handleServerMessage(message: JSONObject) {
        val type = message.optString("type")
        val remoteId = message.optString("src")
        if (remoteId.isBlank()) return
        if (type == "LEAVE") {
            sessions.values.filter { it.peerId == remoteId }.toList().forEach(::closeSession)
            listener.onPeerDisconnected(remoteId)
            return
        }
        val payload = message.optJSONObject("payload") ?: return
        val connectionId = payload.optString("connectionId")
        if (connectionId.isBlank()) return
        when (type) {
            "OFFER" -> handleOffer(remoteId, connectionId, payload)
            "ANSWER" -> handleAnswer(remoteId, connectionId, payload)
            "CANDIDATE" -> handleCandidate(remoteId, connectionId, payload)
        }
    }

    fun close() {
        sessions.values.toList().forEach(::closeSession)
        factory.dispose()
    }

    private fun createSession(remoteId: String, connectionId: String): Session {
        val iceServers = listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer()
        )
        val config = PeerConnection.RTCConfiguration(iceServers)
        val observer = object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (state == PeerConnection.IceConnectionState.FAILED ||
                    state == PeerConnection.IceConnectionState.DISCONNECTED) {
                    listener.onStatus("Canal com $remoteId perdeu conectividade.")
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidate(candidate: IceCandidate?) {
                if (candidate == null) return
                val candidateJson = JSONObject()
                    .put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid)
                    .put("sdpMLineIndex", candidate.sdpMLineIndex)
                val candidatePayload = JSONObject()
                    .put("candidate", candidateJson)
                    .put("type", "data")
                    .put("connectionId", connectionId)
                sendSignal("CANDIDATE", remoteId, candidatePayload)
            }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(channel: DataChannel?) {
                if (channel != null) attachDataChannel(sessions[connectionId] ?: return, channel)
            }
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
        }
        val peerConnection = factory.createPeerConnection(config, observer)
            ?: throw IllegalStateException("A fábrica WebRTC não criou o PeerConnection.")
        val session = Session(remoteId, connectionId, peerConnection)
        earlyCandidates.remove(candidateKey(remoteId, connectionId))?.let { session.pendingCandidates.addAll(it) }
        sessions[connectionId] = session
        return session
    }

    private fun handleOffer(remoteId: String, connectionId: String, payload: JSONObject) {
        if (sessions.containsKey(connectionId)) closeSession(sessions[connectionId]!!)
        val session = try { createSession(remoteId, connectionId) } catch (e: Exception) {
            listener.onStatus(e.message ?: "Falha ao aceitar oferta WebRTC.")
            return
        }
        val sdpObject = payload.optJSONObject("sdp") ?: return closeSession(session)
        val sdp = SessionDescription(SessionDescription.Type.OFFER, sdpObject.optString("sdp"))
        session.peerConnection.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() {
                session.remoteDescriptionReady = true
                flushCandidates(session)
                session.peerConnection.createAnswer(object : SdpObserver {
                    override fun onCreateSuccess(answer: SessionDescription?) {
                        if (answer == null) return closeSession(session)
                        session.peerConnection.setLocalDescription(object : SdpObserver {
                            override fun onSetSuccess() {
                                val answerSdp = JSONObject()
                                    .put("type", "answer")
                                    .put("sdp", answer.description)
                                val answerPayload = JSONObject()
                                    .put("sdp", answerSdp)
                                    .put("type", "data")
                                    .put("connectionId", connectionId)
                                sendSignal("ANSWER", remoteId, answerPayload)
                            }
                            override fun onSetFailure(error: String?) {
                                listener.onStatus("Falha ao responder conexão: $error")
                                closeSession(session)
                            }
                            override fun onCreateSuccess(description: SessionDescription?) {}
                            override fun onCreateFailure(error: String?) {}
                        }, answer)
                    }
                    override fun onCreateFailure(error: String?) {
                        listener.onStatus("Falha ao responder oferta: $error")
                        closeSession(session)
                    }
                    override fun onSetSuccess() {}
                    override fun onSetFailure(error: String?) {}
                }, MediaConstraints())
            }
            override fun onSetFailure(error: String?) {
                listener.onStatus("Oferta WebRTC inválida: $error")
                closeSession(session)
            }
            override fun onCreateSuccess(description: SessionDescription?) {}
            override fun onCreateFailure(error: String?) {}
        }, sdp)
    }

    private fun handleAnswer(remoteId: String, connectionId: String, payload: JSONObject) {
        val session = sessions[connectionId] ?: return
        if (session.peerId != remoteId) return
        val sdpObject = payload.optJSONObject("sdp") ?: return
        val sdp = SessionDescription(SessionDescription.Type.ANSWER, sdpObject.optString("sdp"))
        session.peerConnection.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() {
                session.remoteDescriptionReady = true
                flushCandidates(session)
            }
            override fun onSetFailure(error: String?) {
                listener.onStatus("Falha ao confirmar conexão: $error")
                closeSession(session)
            }
            override fun onCreateSuccess(description: SessionDescription?) {}
            override fun onCreateFailure(error: String?) {}
        }, sdp)
    }

    private fun handleCandidate(remoteId: String, connectionId: String, payload: JSONObject) {
        val session = sessions[connectionId]
        val json = payload.optJSONObject("candidate") ?: return
        val candidate = IceCandidate(
            json.optString("sdpMid").takeIf { it.isNotBlank() },
            json.optInt("sdpMLineIndex"),
            json.optString("candidate")
        )
        if (session == null) {
            earlyCandidates.computeIfAbsent(candidateKey(remoteId, connectionId)) { CopyOnWriteArrayList() }.add(candidate)
            return
        }
        if (session.peerId != remoteId) return
        if (session.remoteDescriptionReady) session.peerConnection.addIceCandidate(candidate)
        else session.pendingCandidates.add(candidate)
    }

    private fun flushCandidates(session: Session) {
        session.pendingCandidates.toList().forEach { session.peerConnection.addIceCandidate(it) }
        session.pendingCandidates.clear()
    }

    private fun candidateKey(remoteId: String, connectionId: String): String =
        remoteId + "|" + connectionId

    private fun attachDataChannel(session: Session, channel: DataChannel) {
        session.dataChannel = channel
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                if (channel.state() == DataChannel.State.OPEN) {
                    val hello = JSONObject()
                        .put("type", "hello")
                        .put("protocol", TransferProtocol.VERSION)
                        .put("capabilities", JSONArray().put("heartbeat-v1").put("cancel-v1"))
                        .put("device", JSONObject()
                            .put("id", localPeerId)
                            .put("name", localName)
                            .put("version", "0.2.0-dev"))
                    sendData(session, hello)
                    listener.onStatus("Canal P2P aberto; identificando dispositivo…")
                } else if (channel.state() == DataChannel.State.CLOSED) {
                    closeSession(session)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                val message = try { JSONObject(String(bytes, Charsets.UTF_8)) } catch (_: Exception) { return }
                handleDataMessage(session, message)
            }
        })
    }

    private fun handleDataMessage(session: Session, message: JSONObject) {
        when (message.optString("type")) {
            "hello" -> {
                val device = message.optJSONObject("device") ?: return
                val reportedId = device.optString("id")
                if (reportedId != session.peerId) {
                    closeSession(session)
                    return
                }
                session.remoteName = device.optString("name", session.peerId)
                val ack = JSONObject()
                    .put("type", "hello-ack")
                    .put("protocol", TransferProtocol.VERSION)
                    .put("deviceId", localPeerId)
                sendData(session, ack)
            }
            "hello-ack" -> {
                if (message.optString("deviceId") != session.peerId) return
                session.authenticatedHello = true
                listener.onPeerConnected(session.peerId, session.remoteName)
                listener.onStatus("Conexão P2P ativa com ${session.remoteName}.")
            }
            "heartbeat" -> sendData(session, JSONObject()
                .put("type", "heartbeat-ack")
                .put("sentAt", message.optLong("sentAt")))
            "file-start" -> sendData(session, JSONObject()
                .put("type", "file-reject")
                .put("id", message.optString("id"))
                .put("reason", "android-transfer-not-ready"))
        }
    }

    private fun sendData(session: Session, message: JSONObject) {
        val bytes = message.toString().toByteArray(Charsets.UTF_8)
        val buffer = DataChannel.Buffer(ByteBuffer.wrap(bytes), false)
        session.dataChannel?.send(buffer)
    }

    private fun sendSignal(type: String, destination: String, payload: JSONObject) {
        val envelope = JSONObject()
            .put("type", type)
            .put("dst", destination)
            .put("payload", payload)
        if (!signaling.send(envelope)) listener.onStatus("Sinalização indisponível para negociar o canal.")
    }

    private fun closeSession(session: Session) {
        if (session.closed) return
        session.closed = true
        sessions.remove(session.connectionId)
        earlyCandidates.remove(candidateKey(session.peerId, session.connectionId))
        try { session.dataChannel?.close() } catch (_: Exception) {}
        try { session.peerConnection.close() } catch (_: Exception) {}
        try { session.peerConnection.dispose() } catch (_: Exception) {}
        listener.onPeerDisconnected(session.peerId)
    }

    companion object {
        @Volatile private var factoryInitialized = false
    }
}
