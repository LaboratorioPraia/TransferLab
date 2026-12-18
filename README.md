# TransferLab 0.4.2 — estabilidade de negociação PeerJS

## Novidades 0.4.2
- Corrige a seleção determinística de conexões simultâneas: os dois computadores podem iniciar a negociação ao mesmo tempo, e o TransferLab agora escolhe o candidato prioritário mesmo antes de o DataChannel abrir.
- Evita que a substituição de um candidato agende uma reconexão concorrente e inicie um ciclo de tentativas nos dois computadores.
- Mantém os servidores STUN existentes. O TURN precisa de serviço ativo e credenciais próprias; os servidores TURN públicos gratuitos do PeerJS foram descontinuados em 2023 e não são usados nesta versão.
- Corrige o nome do instalador para coincidir com o esperado pelo atualizador interno e com o manifesto SHA-256.
- A publicação automatizada gera o instalador Windows x64 e o manifesto SHA-256.

Esta versão adiciona persistência e backup separados para a identidade permanente, controles de reconexão e remoção de dispositivos, renomeação de dispositivos offline, maximizar/restaurar a janela e bloqueio de seleção acidental de texto. O cliente Android será desenvolvido como aplicativo nativo separado que compartilha o protocolo de transferência; não é um empacotamento Electron.

# TransferLab 0.3.2 — estabilidade de reconexão PeerJS

Aplicativo Windows para transferência de arquivos entre computadores usando PeerJS/WebRTC DataChannel.

## Novidades 0.3.0
- Conexões simultâneas com vários computadores, sem rejeitar uma conexão apenas porque outra já está ativa.
- Estado, identificação, autenticação, fila de mensagens, confirmação de blocos e recebimento isolados por dispositivo.
- Seleção do computador de destino na aba **Dispositivos**; cada computador pode receber um nome local personalizado.
- Pasta de recebimento exclusiva por computador, com retorno à pasta padrão compartilhada quando desejado.
- A pasta exclusiva também é usada como destino sugerido quando o recebimento requer confirmação manual.
- Diálogos de progresso separados por transferência, mostrando envios e recebimentos de forma independente.
- Diálogos de progresso minimizáveis e sem permanecer fixados sobre todas as janelas.
- Diálogo de escolha do local de recebimento independente da janela principal, evitando que uma janela oculta impeça a confirmação do início do arquivo.
- Logs explícitos de abertura e fechamento do diálogo de recebimento para facilitar o diagnóstico.

## Estabilidade 0.3.2
- Monitoramento periódico de cada canal entre versões que anunciam a capacidade `heartbeat-v1` (sinal a cada 5 segundos; sessão considerada sem resposta após 22 segundos).
- Ao perder a sinalização PeerJS, descarta sessões antigas, reconecta a sinalização com espera progressiva e tenta restabelecer automaticamente os dispositivos conhecidos.
- Ao recuperar a rede local, inicia novamente a sinalização e a reconexão dos dispositivos que estavam conectados.
- O botão Conectar verifica e descarta sessões antigas antes de abrir um novo canal, apresentando o estado da tentativa.
- Desconexão manual é comunicada ao outro computador e pausa a reconexão automática nos dois lados; uma nova conexão manual reativa a sessão.
- Diagnóstico usa a referência real da conexão selecionada e não marca ICE como falha quando PeerJS não expõe essa propriedade, mas o canal está aberto.
- Diálogos de envio e recebimento oferecem Cancelar transferência. O cancelamento informa o outro lado, interrompe a fila de blocos e apaga o arquivo parcial.
- Na inicialização, remove arquivos parciais abandonados do TransferLab nas pastas de recebimento configuradas.
- Compatibilidade: heartbeat é negociado por capacidade; clientes anteriores que não anunciam esse recurso não são desconectados por ausência de resposta ao heartbeat. Para cancelamento iniciado pelo receptor, também é enviado o comando de rejeição compatível com clientes anteriores.

## Correção de reconexão simultânea 0.3.2
- Durante a recuperação de rede, os dois computadores podem iniciar uma conexão ao mesmo tempo. A conexão determinística escolhida pode substituir a primeira tentativa; a versão anterior encerrava a espera ao observar o fechamento inicial e, no tratamento de erro, podia fechar também a sessão substituta.
- A espera agora acompanha a sessão substituta por até 6 segundos após o primeiro fechamento, retorna o canal identificado e só encerra a conexão que pertence à tentativa que falhou. Uma sessão inbound vencedora não é mais descartada por causa do fechamento da tentativa outbound.
- Logs adicionais registram a troca de candidato de conexão e quando uma sessão substituta é preservada.

## Estabilidade e integridade
- Protocolo PeerJS v4, transferência em blocos confirmados e validação SHA-256 antes de publicar o arquivo final.
- Histórico persistente, reenvio manual e monitoramento contínuo de pastas.
- Configurações e dispositivos confiáveis preservados entre atualizações.
- Os dados de sessão são isolados por conexão: uma sessão não substitui nem limpa o estado de outra.

## Pastas de recebimento
- **Pasta padrão:** definida em Configurações e usada para todos os computadores sem uma pasta exclusiva.
- **Pasta exclusiva:** na aba Dispositivos, escolha uma pasta para aquele computador.
- **Usar pasta padrão:** remove a preferência exclusiva e volta a usar a pasta global.
- Arquivos de dispositivos confiáveis podem ser recebidos automaticamente; dispositivos não confiáveis continuam exigindo confirmação do local de salvamento.

## Limitações de rede
A sinalização usa o servidor público PeerJS. Os arquivos trafegam diretamente pelo WebRTC, com descoberta STUN. O serviço TURN gratuito do PeerJS foi descontinuado; portanto, esta versão não promete retransmissão TURN. Redes com NAT simétrico ou firewalls restritivos ainda podem impedir a conexão direta. Para esses ambientes, é necessário configurar um serviço TURN ativo (preferencialmente próprio, com credenciais rotativas e transporte TCP/TLS).

## Arquitetura x86/x64
- Windows x64: Electron 35.1.5.
- Windows x86: Electron 22.3.27, runtime legado sem o mesmo nível de atualizações de segurança. Recomendamos Windows 64 bits sempre que possível.
- O instalador universal detecta a arquitetura e executa o pacote correspondente.

## Homologação necessária
1. Instalar e atualizar sobre a versão anterior em Windows x64.
2. Conectar pelo menos três computadores simultaneamente.
3. Enviar arquivos de A para B e de A para C ao mesmo tempo.
4. Receber simultaneamente de B e C no mesmo computador.
5. Desconectar um computador durante uma transferência e confirmar que as outras sessões continuam.
6. Testar pasta exclusiva, pasta padrão e recebimento manual.
7. Minimizar e restaurar vários diálogos de progresso.
8. Validar hash SHA-256 e histórico após reiniciar.
9. Testar o instalador universal em Windows 32 bits físico ou virtual.

A compilação bem-sucedida não substitui os testes reais entre computadores e redes distintas.

## Desenvolvimento
Requer Node.js 22 no ambiente de desenvolvimento.

```bash
npm install
npm start
npm run dist
```
