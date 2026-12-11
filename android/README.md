# TransferLab Android — cliente nativo em desenvolvimento

Este é um aplicativo Android nativo em Kotlin + Jetpack Compose. Não é um WebView e não reutiliza Electron.

## Estado implementado

- Projeto Android/Gradle e interface branca/azul.
- Identificador local persistido em SharedPreferences.
- Cliente WebSocket compatível com o envelope de sinalização PeerJS 1.5.5.
- Registro do identificador Android no servidor público PeerJS.
- Heartbeat de sinalização e reconexão automática com espera progressiva.
- Tratamento de código já utilizado e erro de chave.
- Contrato inicial documentado para o protocolo de transferência v4 do Windows.
- Workflow para compilar APK de desenvolvimento.

**Limitação atual:** o Android consegue registrar o identificador no serviço PeerJS, mas ainda não estabelece o canal WebRTC DataChannel e não transfere arquivos. A sinalização não deve ser confundida com uma conexão P2P pronta.

## Próximas etapas obrigatórias

1. Implementar WebRTC DataChannel compatível com a negociação PeerJS: OFFER, ANSWER e CANDIDATE, mantendo o connectionId e os metadados.
2. Validar a negociação entre Android e Windows em redes locais e redes móveis; adicionar TURN se necessário.
3. Implementar handshake hello / hello-ack e compatibilidade explícita com protocolo v4.
4. Implementar envio/recebimento em blocos de 8 KiB, confirmação de cada bloco e validação SHA-256.
5. Implementar cancelamento nos dois sentidos e remoção segura de arquivos parciais.
6. Implementar seletor de arquivos e SAF para destinos de recebimento.
7. Implementar monitoramento de pastas com as restrições de execução em segundo plano do Android, notificações e consentimentos necessários.
8. Implementar atualização assinada e distribuída por canal oficial.
9. Testar em aparelhos físicos, Wi-Fi local, redes móveis e cenários de perda/retorno de rede.

## Compilar localmente

Requer JDK 17 e Android SDK Platform 35.

    gradle --no-daemon :app:assembleDebug

O APK de desenvolvimento é gerado em app/build/outputs/apk/debug/app-debug.apk.
