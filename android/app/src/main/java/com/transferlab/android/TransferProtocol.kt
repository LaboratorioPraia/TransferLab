package com.transferlab.android

/** Compatibility contract shared with the Windows Electron client. */
object TransferProtocol {
    const val VERSION = 4
    const val CHUNK_BYTES = 8 * 1024
    const val ENCODING = "base64-json"
    const val HELLO = "hello"
    const val HELLO_ACK = "hello-ack"
    const val FILE_START = "file-start"
    const val FILE_ACCEPT = "file-accept"
    const val FILE_REJECT = "file-reject"
    const val FILE_CHUNK = "file-chunk"
    const val FILE_CHUNK_ACK = "file-chunk-ack"
    const val FILE_END = "file-end"
    const val FILE_COMPLETE = "file-complete"
    const val HEARTBEAT = "heartbeat"
    const val HEARTBEAT_ACK = "heartbeat-ack"
    const val FILE_CANCEL = "file-cancel"
    val capabilities = setOf("heartbeat-v1", "cancel-v1")
}

data class TransferDevice(val id: String, val name: String, val version: String)
data class TransferProgress(
    val transferId: String,
    val fileName: String,
    val totalBytes: Long,
    val transferredBytes: Long,
    val direction: Direction,
    val state: State
) {
    enum class Direction { SEND, RECEIVE }
    enum class State { WAITING, TRANSFERRING, VERIFYING, COMPLETE, CANCELLED, FAILED }
}
