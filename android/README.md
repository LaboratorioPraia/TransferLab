# TransferLab Android — base nativa

Este diretório inicia o cliente Android nativo em Kotlin + Jetpack Compose. Não é um WebView e não reutiliza Electron.

## Estado atual

- Projeto Android/Gradle inicializado.
- Interface inicial em identidade branca e azul.
- Identificador local persistido em SharedPreferences.
- Contrato documentado para o protocolo de transferência v4 do Windows.
- Workflow separado para compilar um APK de desenvolvimento.

**Ainda não é um cliente de transferência funcional.** A conexão com o Windows depende da implementação nativa do protocolo de sinalização PeerJS e do canal WebRTC.

## Próximas etapas obrigatórias

1. Implementar cliente de sinalização compatível com o servidor PeerJS utilizado pelo Windows.
2. Implementar WebRTC DataChannel e negociação ICE; testar também redes que exigem TURN.
3. Implementar handshake hello / hello-ack e compatibilidade explícita com protocolo v4.
4. Implementar envio/recebimento em blocos de 8 KiB, confirmação de cada bloco e validação SHA-256 antes de concluir o arquivo.
5. Implementar cancelamento nos dois sentidos e remoção segura de arquivos parciais.
6. Implementar seletor de arquivos e SAF para destinos de recebimento.
7. Implementar monitoramento de pastas com as restrições de execução em segundo plano do Android, notificações e consentimentos necessários.
8. Implementar atualização assinada e distribuída por canal oficial; não instalar APKs sem validar assinatura e origem.
9. Testar em aparelhos físicos, Wi-Fi local, redes móveis e cenários de perda/retorno de rede.

## Compilar localmente

Requer JDK 17 e Android SDK Platform 35.

    gradle --no-daemon :app:assembleDebug

O APK de desenvolvimento é gerado em app/build/outputs/apk/debug/app-debug.apk.
