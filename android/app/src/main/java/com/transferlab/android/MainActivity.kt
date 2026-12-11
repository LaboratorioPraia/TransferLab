package com.transferlab.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Send
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.UUID

private val Blue = Color(0xFF1748D8)
private val Ink = Color(0xFF182230)
private val Muted = Color(0xFF667085)
private val Canvas = Color(0xFFF6F8FC)

class MainActivity : ComponentActivity() {
    private val signalingStatus = mutableStateOf("Conectando ao servidor PeerJS…")
    private var signalingClient: PeerJsSignalingClient? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("transferlab_identity", MODE_PRIVATE)
        val deviceId = prefs.getString("device_id", null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString("device_id", it).apply()
        }

        signalingClient = PeerJsSignalingClient(deviceId, object : PeerJsSignalingClient.Listener {
            override fun onState(state: PeerJsSignalingClient.State, detail: String?) {
                signalingStatus.value = when (state) {
                    PeerJsSignalingClient.State.CONNECTING -> "Conectando ao servidor PeerJS…"
                    PeerJsSignalingClient.State.REGISTERED -> "Servidor PeerJS conectado"
                    PeerJsSignalingClient.State.RECONNECTING -> "Reconectando sinalização…"
                    PeerJsSignalingClient.State.ID_TAKEN -> "Código já está em uso"
                    PeerJsSignalingClient.State.ERROR -> "Falha na sinalização"
                    PeerJsSignalingClient.State.CLOSED -> "Sinalização encerrada"
                }
                if (!detail.isNullOrBlank() && state != PeerJsSignalingClient.State.REGISTERED) {
                    signalingStatus.value += " · " + detail
                }
            }

            override fun onServerMessage(message: org.json.JSONObject) {
                // PeerJS OFFER/ANSWER/CANDIDATE messages are handled by the WebRTC layer in the next milestone.
            }
        }).also { it.connect() }

        setContent {
            MaterialTheme(colorScheme = lightColorScheme(
                primary = Blue, background = Canvas, surface = Color.White,
                onBackground = Ink, onSurface = Ink
            )) { TransferLabHome(deviceId, signalingStatus.value) }
        }
    }

    override fun onDestroy() {
        signalingClient?.close()
        signalingClient = null
        super.onDestroy()
    }
}

@Composable
private fun TransferLabHome(deviceId: String, signalingStatus: String) {
    val clipboard = LocalClipboardManager.current
    Surface(Modifier.fillMaxSize(), color = Canvas) {
        Column(
            Modifier.fillMaxSize().padding(horizontal = 22.dp, vertical = 28.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("TransferLab", fontSize = 27.sp, fontWeight = FontWeight.Bold, color = Ink)
                Text("Compartilhamento de arquivos", color = Muted, fontSize = 14.sp)
            }
            Card(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = Color.White)
            ) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Outlined.Devices, contentDescription = null, tint = Blue)
                        Spacer(Modifier.width(9.dp))
                        Text("Este dispositivo", fontWeight = FontWeight.SemiBold)
                    }
                    Text("Código permanente", color = Muted, fontSize = 12.sp)
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(deviceId, Modifier.weight(1f), fontSize = 13.sp, color = Ink)
                        Icon(
                            Icons.Outlined.ContentCopy, contentDescription = "Copiar código",
                            tint = Blue,
                            modifier = Modifier.clickable {
                                clipboard.setText(AnnotatedString(deviceId))
                            }.padding(8.dp)
                        )
                    }
                }
            }
            Card(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(20.dp),
                colors = CardDefaults.cardColors(containerColor = Color.White)
            ) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Sinalização", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                        Text(
                            if (signalingStatus == "Servidor PeerJS conectado") "Online" else "Status",
                            color = Blue, fontSize = 12.sp, fontWeight = FontWeight.Medium
                        )
                    }
                    Text(signalingStatus, color = Ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    Text(
                        "O Android já registra seu código no servidor de sinalização. O canal direto WebRTC e a transferência de arquivos ainda estão em desenvolvimento.",
                        color = Muted, fontSize = 12.sp, lineHeight = 18.sp
                    )
                }
            }
            Text("Módulos em desenvolvimento", fontWeight = FontWeight.SemiBold, color = Ink)
            FeatureRow(Icons.Outlined.Send, "Enviar e receber", "Transferências diretas com confirmação de blocos")
            FeatureRow(Icons.Outlined.FolderOpen, "Pastas monitoradas", "Envio automático para dispositivos autorizados")
            FeatureRow(Icons.Outlined.History, "Histórico", "Registros, progresso e cancelamento")
            Spacer(Modifier.weight(1f))
            Text(
                "ANDROID 0.2.0-DEV · PROTOCOLO 4",
                Modifier.align(Alignment.CenterHorizontally),
                color = Muted, fontSize = 10.sp, letterSpacing = 1.sp
            )
        }
    }
}

@Composable
private fun FeatureRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    subtitle: String
) {
    Row(
        Modifier.fillMaxWidth().background(Color.White, RoundedCornerShape(14.dp))
            .padding(horizontal = 14.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, contentDescription = null, tint = Blue)
        Spacer(Modifier.width(12.dp))
        Column {
            Text(title, fontWeight = FontWeight.Medium, color = Ink, fontSize = 14.sp)
            Text(subtitle, color = Muted, fontSize = 12.sp)
        }
    }
}
