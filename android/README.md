# TransferLab Android — cliente nativo em desenvolvimento

Este é um aplicativo Android nativo em Kotlin + Jetpack Compose. Não é um WebView e não reutiliza Electron.

## Estado implementado

- Projeto Android/Gradle e interface branca/azul.
- Identificador local persistido em SharedPreferences.
- Cliente WebSocket de sinalização PeerJS 1.5.5, com registro do ID permanente.
- Heartbeat de sinalização e reconexão automática com espera progressiva.
- Negociação WebRTC DataChannel compatível com os envelopes PeerJS OFFER, ANSWER e CANDIDATE.
- Tratamento de candidatos ICE que chegam antes da oferta, isolados por dispositivo e connectionId.
- Handshake de identidade hello / hello-ack com o protocolo TransferLab v4.
- Tela para inserir o código do TransferLab Windows e iniciar uma conexão direta.
- Workflow separado para compilar APK de desenvolvimento.

**Limitação atual:** o aplicativo já tem a camada de sinalização e a negociação do canal P2P, mas ainda não envia nem recebe arquivos. Mensagens file-start são recusadas explicitamente até que o armazenamento Android, a verificação SHA-256 e o controle de transferências estejam prontos. A conexão também precisa ser validada em aparelhos físicos contra a versão Windows.

## Próximas etapas obrigatórias

1. Implementar seleção de arquivos e envio em blocos de 8 KiB com confirmação individual.
2. Implementar recebimento com seletor de pasta SAF, arquivo temporário, validação SHA-256 e finalização segura.
3. Implementar cancelamento nos dois sentidos e limpeza de arquivos parciais.
4. Implementar lista de vários dispositivos conectados/salvos e histórico de transferências.
5. Implementar monitoramento de pastas com as restrições de execução em segundo plano do Android, notificações e consentimentos necessários.
6. Implementar reconexão de canais P2P após perda de rede e adicionar TURN para redes restritivas, se necessário.
7. Implementar atualização assinada e distribuída por canal oficial.
8. Testar em aparelhos físicos, Wi-Fi local, redes móveis e cenários de perda/retorno de rede.

## Compilar localmente

Requer JDK 17 e Android SDK Platform 35.

    gradle --no-daemon :app:assembleDebug

O APK de desenvolvimento é gerado em app/build/outputs/apk/debug/app-debug.apk.
