// TransferLab 0.4.8: resilient ICE negotiation, delayed replacement handling and diagnostics.
// TransferLab 0.4.2 CI: build with electron-builder publishing disabled; release uploads the installer separately.
// PeerJS JSON serialization expands binary data to Base64. Keep each payload
// comfortably below the DataChannel/PeerJS JSON message limit.
const CHUNK = 8 * 1024;
window.transferProtocolInfo = { version: 4, chunkBytes: CHUNK, encoding: 'base64-json', acknowledgedChunks: true };
// Direct LAN ICE is always attempted first. Optional authenticated TURN entries are loaded from local settings.
const BASE_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
function buildPeerOptions(){
 let custom=[];
 try{
  const parsed=JSON.parse(settings?.turnIceServersJson||'[]');
  if(Array.isArray(parsed))custom=parsed.filter(item=>item&&((typeof item.urls==='string'&&/^turns?:/i.test(item.urls))||(Array.isArray(item.urls)&&item.urls.some(url=>/^turns?:/i.test(url))))&&typeof item.username==='string'&&typeof item.credential==='string');
 }catch(error){log('warning','turn-configuration-invalid',{message:error.message});}
 log('info','ice-configuration-ready',{stunServers:BASE_ICE_SERVERS.length,turnServers:custom.length,relayFallbackConfigured:custom.length>0});
 return {host:'0.peerjs.com',port:443,path:'/',secure:true,debug:1,config:{iceServers:[...BASE_ICE_SERVERS,...custom],sdpSemantics:'unified-plan',iceTransportPolicy:'all',iceCandidatePoolSize:4}};
}
let peer=null, conn=null, files=[], deviceInfo=null, settings=null, remoteDevice=null, remoteAuthenticated=false;
let transfers=0, reconnectTimer=null, peerReconnectDelay=2000, selectedSession=null;
const reconnectBackoffMs=[5000,15000,30000,60000,120000,300000];
const autoQueueByTarget = new Map();
const sessions=new Map(), sessionByConnection=new WeakMap(), autoReconnectPeers=new Set(), reconnectingTargets=new Set(), reconnectAttempts=new Map(), cancelledTransfers=new Set(), connectionAttempts=new Map(), targetReconnectTimers=new Map(), manuallyRemovedPeers=new Set(), connectionCancelTokens=new Map();
function assertConnectionNotCancelled(id,token){if(connectionCancelTokens.get(id)!==token||manuallyRemovedPeers.has(id))throw new Error('Conexão cancelada porque o dispositivo foi removido.');}
async function allowPeerAgain(id){const key=String(id);const active=sessions.get(key);const activeReady=!!(active?.connection?.open&&active.remoteDevice?.id===key&&active.lastHelloAckDeviceId===key&&active.health!=='lost');const hadPendingAttempt=connectionAttempts.has(key);if(!activeReady){autoReconnectPeers.delete(key);cancelTargetReconnect(key);log('info','manual-reconnect-cleared-stale-attempts',{peer:key,hadSession:!!active,hadPendingAttempt});}manuallyRemovedPeers.delete(key);connectionCancelTokens.set(key,(connectionCancelTokens.get(key)||0)+1);const previousBlocked=settings?.blockedDevices||[];const blocked=previousBlocked.filter(value=>String(value)!==key);const blockedEntryRemoved=blocked.length!==previousBlocked.length;if(blockedEntryRemoved)settings=await window.transferAPI.saveSettings({blockedDevices:blocked});log('info','device-reconnect-authorized',{peer:key,blockedEntryRemoved});}
let knownDevicesQueue=Promise.resolve();
const pendingAccept=new Map(), pendingComplete=new Map(), pendingChunk=new Map(), expectedSizes=new Map(), rejectionReasons=new Map();
const $=id=>document.getElementById(id);
const log=(level,event,details={})=>window.transferAPI.diagnosticLog({level,event,details}).catch(()=>false);
const toast=message=>{const el=$('toast');if(!el)return;el.textContent=message;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),4500);};
function fmt(n){if(n<1024)return n+' B';const u=['KB','MB','GB','TB'];let i=-1;do{n/=1024;i++;}while(n>=1024&&i<u.length-1);return n.toFixed(1)+' '+u[i];}
function row(name,size,direction,deviceName=''){const el=document.createElement('div');el.className='transferrow';el.innerHTML='<div class="fileicon">'+(direction==='send'?'↑':'↓')+'</div><div class="filemeta"><b></b><small></small><div class="bar"><i></i></div></div><span class="percent">0%</span>';el.querySelector('b').textContent=name;el.querySelector('small').textContent=fmt(size)+' · '+(deviceName?deviceName+' · ':'')+(direction==='send'?'Aguardando confirmação':'Recebendo');const host=$('activityList');host.classList.remove('empty');if(host.querySelector('.empty'))host.innerHTML='';host.appendChild(el);transfers++;$('transferCount').textContent=transfers+' itens';return{bar:el.querySelector('.bar i'),pct:el.querySelector('.percent'),meta:el.querySelector('small')};}
function sessionFor(connection){return connection?sessionByConnection.get(connection)||null:null;}
async function rememberPeer(id,name=id,autoReconnect=true){const key=String(id||'');if(!key||key===deviceInfo?.id)return;const operation=knownDevicesQueue.then(async()=>{const list=[...(settings?.knownDevices||[])].filter(item=>item.id!==key);list.push({id:key,name:String(name||key).slice(0,80),autoReconnect:!!autoReconnect,lastSeenAt:new Date().toISOString()});settings=await window.transferAPI.saveSettings({knownDevices:list});renderSessions();});knownDevicesQueue=operation.catch(()=>{});return operation;}
function selectSession(session){selectedSession=session||null;conn=session?.connection||null;window.transferConnection=conn;window.transferLastHelloAckDeviceId=session?.lastHelloAckDeviceId||null;remoteDevice=session?.remoteDevice||null;remoteAuthenticated=!!session?.authenticated;$('remoteDeviceLabel').textContent=session?.remoteDevice?session.remoteDevice.name+' · '+session.remoteDevice.id:'Nenhum dispositivo selecionado';setConnected(!!session?.connection?.open);renderFiles();renderSessions();}
function setConnected(ok){const ready=s=>!!(s?.connection?.open&&s.remoteDevice&&s.lastHelloAckDeviceId===s.remoteDevice.id&&s.health!=='lost');const active=[...sessions.values()].filter(ready).length;const reconnecting=[...autoReconnectPeers].filter(id=>!sessions.get(id)?.connection?.open).length;const selectedReady=ready(selectedSession);$('peerStatus').textContent=active?active+' dispositivo(s) conectado(s)'+(reconnecting?' · '+reconnecting+' reconectando':''):reconnecting?'Reconectando dispositivos…':'Aguardando conexão';$('connectionState').textContent=ok?(selectedSession?.health==='degraded'?'Canal ativo · sinalização reconectando':selectedReady?'Conexão ativa · '+(remoteDevice?.name||'identificando'):'Confirmando retorno do dispositivo…'):(navigator.onLine?(peer?.open?'Disponível para conectar':'Reconectando sinalização'):'Sem conexão de rede')+(sessions.size?' · '+sessions.size+' sessão(ões)':'');$('sendBtn').disabled=!(selectedReady&&files.length);$('trustCurrentBtn').disabled=!selectedReady;}
function encodeBase64(value){const b=value instanceof ArrayBuffer?new Uint8Array(value):new Uint8Array(value.buffer||value,value.byteOffset||0,value.byteLength);let s='';for(let i=0;i<b.length;i+=0x6000)s+=String.fromCharCode(...b.subarray(i,i+0x6000));return btoa(s);}
function decodeBase64(value){const s=atob(value),b=new Uint8Array(s.length);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b.buffer;}
function waitFor(map,id,timeout=45000){return new Promise(resolve=>{const timer=setTimeout(()=>{map.delete(id);resolve(false);},timeout);map.set(id,value=>{clearTimeout(timer);map.delete(id);resolve(value);});});}
function resolvePending(map,key,value){const fn=map.get(key);if(fn)fn(value);}
function rejectPending(reason){for(const map of [pendingAccept,pendingComplete,pendingChunk]){for(const resolve of map.values())resolve(false);map.clear();}expectedSizes.clear();if(reason)toast(reason);}
function safeSend(connection,message){if(!connection||!connection.open)throw new Error('Canal de dados fechado.');connection.send(message);}
function sendHello(connection){try{safeSend(connection,{type:'hello',protocol:4,capabilities:['heartbeat-v1','cancel-v1'],device:{id:deviceInfo.id,name:deviceInfo.name,version:deviceInfo.version}});}catch(e){log('warning','hello-send-failed',{message:e.message});}}
function createOutgoingConnection(target,intent='manual'){const connection=peer.connect(target,{reliable:true,serialization:'json',metadata:{initiatorId:deviceInfo.id,intent}});connection.__transferLabInitiatorId=deviceInfo.id;connection.__transferLabIntent=intent;return connection;}
async function init(){
 try{
  deviceInfo=await window.transferAPI.deviceInfo();settings=await window.transferAPI.getSettings();
  $('deviceName').textContent=deviceInfo.name;
  $('myId').textContent=deviceInfo.id;
  $('connectionState').textContent='Código permanente carregado; conectando ao serviço…';
  await populateSettings();
  for(const id of settings?.blockedDevices||[])manuallyRemovedPeers.add(String(id));
  for(const known of settings?.knownDevices||[])if(known.autoReconnect!==false&&!manuallyRemovedPeers.has(String(known.id)))autoReconnectPeers.add(String(known.id));
  await renderHistory();
  await checkForUpdates(false);
  setInterval(()=>checkForUpdates(false),6*60*60*1000);
  peer=new Peer(deviceInfo.id,buildPeerOptions());window.transferPeer=peer;
  peer.on('open',id=>{if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null;}peerReconnectDelay=2000;$('myId').textContent=id;$('connectionState').textContent='Disponível para conectar';for(const session of sessions.values())if(session.connection.open&&session.remoteCapabilities.includes('heartbeat-v1')&&Date.now()-session.lastPongAt<22000)session.health='connected';renderSessions();setConnected(!!selectedSession?.connection?.open);log('info','peer-open',{peerId:id});for(const target of autoReconnectPeers)scheduleTargetReconnect(target,500);});
  peer.on('connection',connection=>{attach(connection);});
  peer.on('error',error=>{const type=String(error.type||'erro');const unavailable=type==='peer-unavailable';console.warn('[TransferLab PeerJS]',type,error.message||'');$('connectionState').textContent=unavailable?'Aguardando dispositivo conhecido':('Serviço de conexão: '+type);log(unavailable?'info':'warning','peerjs-error',{type,message:error.message||String(error),expectedBackgroundRetry:unavailable});if(['network','socket-error','server-error'].includes(type))schedulePeerReconnect();if(!unavailable&&['network','socket-error','server-error','invalid-id','server-error'].includes(type))toast('Serviço de conexão indisponível. O TransferLab continuará tentando em segundo plano.');});
  peer.on('disconnected',()=>{$('connectionState').textContent='Sinalização desconectada; verificando canais e recuperando…';log('warning','peer-disconnected',{sessions:sessions.size});for(const session of [...sessions.values()]){if(session.connection.open&&session.remoteCapabilities.includes('heartbeat-v1')&&Date.now()-session.lastPongAt<22000){session.health='degraded';continue;}const stale=session.connection;try{stale.close();}catch{}releaseConnection(stale,'A sinalização foi perdida e o canal não possui monitoramento ativo. Sessão descartada.');}renderSessions();setConnected(!!selectedSession?.connection?.open);schedulePeerReconnect();});
  peer.on('close',()=>{$('connectionState').textContent='Serviço de conexão encerrado';for(const session of [...sessions.values()]){try{session.connection.close();}catch{}releaseConnection(session.connection,'O serviço de sinalização foi encerrado.');}log('error','peer-closed',{});});
  window.addEventListener('offline',()=>{log('warning','network-offline',{online:false});$('connectionState').textContent='Sem rede · aguardando retorno';for(const session of [...sessions.values()]){try{session.connection.close();}catch{}releaseConnection(session.connection,'A rede deste computador foi interrompida.');}});
  window.addEventListener('online',()=>{log('info','network-online',{online:true});$('connectionState').textContent='Rede restabelecida · recuperando sinalização…';schedulePeerReconnect();for(const target of autoReconnectPeers)scheduleTargetReconnect(target,1200);});
  setTimeout(()=>{if(peer&&!peer.open&&!peer.destroyed){$('connectionState').textContent='Servidor não respondeu. Código permanente preservado; verificando novamente…';log('warning','peer-open-timeout',{peerId:deviceInfo.id,server:'0.peerjs.com'});schedulePeerReconnect();}},15000);
  window.transferAPI.onFolderFileReady(file=>{
   const targetId=String(file?.targetId||'');
   const previous=autoQueueByTarget.get(targetId)||Promise.resolve();
   const next=previous.then(()=>autoSendFileNow(file)).catch(e=>log('error','auto-queue-failed',{targetId,message:e.message}));
   autoQueueByTarget.set(targetId,next);
  });
  const watch=await window.transferAPI.startDeviceFolderWatches().catch(e=>({ok:false,reason:e.message}));
  if(!watch.ok)log('warning','device-folder-watch-not-started',{reason:watch.reason||'unknown',results:watch.results||[]});
 }catch(e){console.error(e);$('connectionState').textContent='Falha ao iniciar aplicativo';toast('Não foi possível iniciar: '+e.message);log('error','startup-failed',{message:e.message,stack:e.stack});}
}
function releaseConnection(connection,reason='Conexão encerrada.',scheduleReconnect=true) {
 const session=sessionFor(connection);if(!session||session.released)return;
 session.released=true;session.health='lost';clearTimeout(session.openTimer);clearTimeout(session.handshakeTimer);clearInterval(session.heartbeatTimer);
 const remoteId=session.remoteDevice?.id||connection.peer||null;
 if(session.incoming){const current=session.incoming;session.incoming=null;window.transferAPI.saveAbort(current.path).catch(()=>{});window.transferAPI.transferDialog({transferId:current.id,direction:'receive',name:current.name,detail:fmt(current.size),percent:0,status:'Conexão perdida · parcial descartado',failed:true}).catch(()=>{});saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:remoteId,error:reason,technical:'O canal foi encerrado antes da confirmação final; arquivo parcial removido.'}).catch(()=>{});}
 for(const id of session.transferIds){for(const map of [pendingAccept,pendingComplete])resolvePending(map,id,false);for(const [key] of pendingChunk)if(key.startsWith(id+':'))resolvePending(pendingChunk,key,false);}
 session.transferIds.clear();if(sessions.get(String(connection.peer))===session)sessions.delete(String(connection.peer));
 if(selectedSession===session){const next=[...sessions.values()].find(x=>x.connection.open&&x.remoteDevice&&x.health!=='lost')||null;selectSession(next);}else{renderSessions();setConnected(!!selectedSession?.connection?.open);}
 log('warning','connection-session-released',{peer:remoteId,reason});
 if(scheduleReconnect&&remoteId&&autoReconnectPeers.has(String(remoteId))&&navigator.onLine&&!connectionAttempts.has(String(remoteId))&&!reconnectingTargets.has(String(remoteId)))scheduleTargetReconnect(String(remoteId),2500);
}
const monitoredPeerConnections=new WeakSet();
function monitorPeerConnection(connection){
 let attempts=0,timer=null,stopped=false;
 const cleanup=()=>{stopped=true;if(timer)clearTimeout(timer);};
 connection.on('close',cleanup);connection.on('error',cleanup);
 const inspect=()=>{
  if(stopped)return;
  const pc=connection.peerConnection||connection._peerConnection;
  if(pc&&!monitoredPeerConnections.has(pc)){
   monitoredPeerConnections.add(pc);
   const snapshot=()=>({iceConnectionState:pc.iceConnectionState||null,connectionState:pc.connectionState||null,iceGatheringState:pc.iceGatheringState||null,signalingState:pc.signalingState||null});
   const record=event=>log(event==='iceconnectionstatechange'&&['failed','disconnected'].includes(pc.iceConnectionState)?'warning':'debug','webrtc-state-change',{peer:connection.peer,event,...snapshot()});
   for(const event of ['iceconnectionstatechange','connectionstatechange','icegatheringstatechange','signalingstatechange'])pc.addEventListener?.(event,()=>record(event));
   pc.addEventListener?.('icecandidate',event=>{if(event.candidate){const candidate=event.candidate;const match=String(candidate.candidate||'').match(/\btyp\s+(host|srflx|relay|prflx)\b/i);log('debug','webrtc-ice-candidate',{peer:connection.peer,candidateType:match?.[1]?.toLowerCase()||'unknown',protocol:candidate.protocol||null});}else log('debug','webrtc-ice-gathering-complete',{peer:connection.peer});});
   pc.addEventListener?.('icecandidateerror',event=>log('warning','webrtc-ice-candidate-error',{peer:connection.peer,url:event.url||null,errorCode:event.errorCode||null,errorText:event.errorText||null}));
   log('info','webrtc-negotiation-observed',{peer:connection.peer,...snapshot()});
   return;
  }
  if(++attempts<80)timer=setTimeout(inspect,100);
  else log('warning','webrtc-peerconnection-not-exposed',{peer:connection.peer,attempts});
 };
 inspect();
}
function attach(connection){
 monitorPeerConnection(connection);
 const key=String(connection.peer);if(manuallyRemovedPeers.has(key)&&connection.metadata?.intent!=='manual'){try{connection.close();}catch{}log('info','incoming-connection-rejected-forgotten-device',{peer:key,intent:connection.metadata?.intent||'unknown'});return null;}if(manuallyRemovedPeers.has(key)&&connection.metadata?.intent==='manual'){void (async()=>{manuallyRemovedPeers.delete(key);autoReconnectPeers.add(key);const previous=settings?.blockedDevices||[];const blocked=previous.filter(value=>String(value)!==key);if(blocked.length!==previous.length)settings=await window.transferAPI.saveSettings({blockedDevices:blocked});const known=(settings?.knownDevices||[]).find(item=>String(item.id)===key);await rememberPeer(key,settings?.deviceAliases?.[key]||known?.name||key,true).catch(()=>{});log('info','incoming-manual-reconnect-authorized',{peer:key,blockedEntryRemoved:blocked.length!==previous.length});})().catch(error=>log('error','incoming-manual-reconnect-authorization-failed',{peer:key,message:error.message}));}const existing=sessions.get(key);
 // Resolve crossed dials even while both DataConnections are still negotiating.
 // Waiting for .open here lets the second candidate overwrite the first and can
 // create a reconnect loop on both peers.
 if(existing&&existing.connection!==connection&&!existing.released){
  const preferredInitiator=String(deviceInfo.id).localeCompare(String(connection.peer))<=0?String(deviceInfo.id):String(connection.peer);
  const existingInitiator=String(existing.connection.__transferLabInitiatorId||existing.connection.metadata?.initiatorId||deviceInfo.id);
  const newInitiator=String(connection.__transferLabInitiatorId||connection.metadata?.initiatorId||connection.peer);
  if(existingInitiator===preferredInitiator||newInitiator!==preferredInitiator){
   try{connection.close();}catch{}
   log('info','connection-candidate-kept-existing',{peer:key,preferredInitiator,existingInitiator,newInitiator,existingOpen:!!existing.connection.open});
   return existing;
  }
  releaseConnection(existing.connection,'Sessão duplicada substituída pela conexão iniciada pelo dispositivo prioritário.',false);
  try{existing.connection.close();}catch{}
  log('info','connection-candidate-replaced',{peer:key,preferredInitiator,existingInitiator,newInitiator});
 }
 const session={connection,remoteDevice:null,authenticated:false,incoming:null,queue:Promise.resolve(),transferIds:new Set(),lastHelloAckDeviceId:null,openTimer:null,handshakeTimer:null,heartbeatTimer:null,lastPongAt:0,remoteCapabilities:[],health:'connecting',released:false};
 sessionByConnection.set(connection,session);sessions.set(key,session);
 if(!selectedSession)selectSession(session);else renderSessions();
 let opened=false;
 const onOpen=()=>{if(opened)return;opened=true;session.health='connected';session.lastPongAt=Date.now();clearTimeout(session.openTimer);log('info','data-channel-open',{peer:connection.peer,initiator:!!connection.__transferLabInitiatorId,metadata:connection.metadata||null});const pc=connection.peerConnection||connection._peerConnection;if(pc){for(const stateName of ['iceconnectionstatechange','connectionstatechange','icegatheringstatechange','signalingstatechange']){pc.addEventListener?.(stateName,()=>log('debug','webrtc-state-change',{peer:connection.peer,event:stateName,iceConnectionState:pc.iceConnectionState||null,connectionState:pc.connectionState||null,iceGatheringState:pc.iceGatheringState||null,signalingState:pc.signalingState||null}));}log('debug','webrtc-state-initial',{peer:connection.peer,iceConnectionState:pc.iceConnectionState||null,connectionState:pc.connectionState||null,iceGatheringState:pc.iceGatheringState||null,signalingState:pc.signalingState||null});}session.handshakeTimer=setTimeout(()=>{if(!session.remoteDevice){log('error','remote-handshake-timeout',{peer:connection.peer,timeoutMs:20000});try{connection.close();}catch{}releaseConnection(connection,'O destino abriu o canal, mas não concluiu a identificação.');}},20000);session.heartbeatTimer=setInterval(()=>{if(!session.remoteCapabilities.includes('heartbeat-v1'))return;if(!connection.open){releaseConnection(connection,'Canal de dados fechado.');return;}if(Date.now()-session.lastPongAt>22000){log('warning','heartbeat-timeout',{peer:connection.peer,ageMs:Date.now()-session.lastPongAt});try{connection.close();}catch{}releaseConnection(connection,'O dispositivo deixou de responder ao monitoramento da conexão.');return;}try{safeSend(connection,{type:'heartbeat',sentAt:Date.now()});}catch(e){try{connection.close();}catch{}releaseConnection(connection,'Falha ao verificar a conexão: '+e.message);}},5000);if(selectedSession===session)selectSession(session);else setConnected(!!selectedSession?.connection?.open);sendHello(connection);};
 connection.on('open',onOpen);if(connection.open)setTimeout(onOpen,0);
 session.openTimer=setTimeout(()=>{if(!opened){log('error','connection-open-timeout',{peer:connection.peer,timeoutMs:30000});try{connection.close();}catch{}releaseConnection(connection,'Tempo limite ao abrir o canal.');}},30000);
 connection.on('data',data=>{if(data?.type==='heartbeat'){try{safeSend(connection,{type:'heartbeat-ack',sentAt:data.sentAt});}catch{}return;}if(data?.type==='heartbeat-ack'){session.lastPongAt=Date.now();return;}session.queue=session.queue.then(()=>handleData(data,connection)).catch(async e=>{console.error(e);await log('error','receive-handler-failed',{peer:connection.peer,message:e.message,stack:e.stack});try{safeSend(connection,{type:'file-reject',id:session.incoming?.id||data?.id,reason:'receiver-error'});}catch{}if(session.incoming){const current=session.incoming;session.incoming=null;await window.transferAPI.saveAbort(current.path);await saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:session.remoteDevice?.id||null,error:e.message,technical:e.stack||e.message});}toast('Erro no recebimento: '+e.message);});});
 connection.on('close',()=>{log('info','peer-data-connection-closed',{peer:connection.peer,opened,identified:!!session.remoteDevice,health:session.health});releaseConnection(connection,'A conexão foi encerrada.');});
 connection.on('error',error=>{log('warning','data-connection-error',{message:error.message||String(error),type:error.type||null,peer:connection.peer,opened,identified:!!session.remoteDevice});try{connection.close();}catch{}releaseConnection(connection,'Erro no canal de dados.');});
 return session;
}
function schedulePeerReconnect(){
 if(!peer||peer.destroyed||peer.open||reconnectTimer||!navigator.onLine)return;
 const delay=peerReconnectDelay;peerReconnectDelay=Math.min(30000,Math.round(peerReconnectDelay*1.7));
 reconnectTimer=setTimeout(()=>{reconnectTimer=null;if(!peer||peer.destroyed||peer.open||!navigator.onLine)return;try{peer.reconnect();log('info','peer-reconnect-attempt',{delay});}catch(e){log('warning','peer-reconnect-failed',{message:e.message});}if(!peer.open)schedulePeerReconnect();},delay);
}
function cancelTargetReconnect(target){const id=String(target);const timer=targetReconnectTimers.get(id);if(timer)clearTimeout(timer);targetReconnectTimers.delete(id);reconnectingTargets.delete(id);reconnectAttempts.delete(id);connectionCancelTokens.set(id,(connectionCancelTokens.get(id)||0)+1);connectionAttempts.delete(id);const pending=sessions.get(id);if(pending){try{pending.connection.close();}catch{}releaseConnection(pending.connection,'Tentativa cancelada pelo usuário.');}}
function scheduleTargetReconnect(target,delay=null){
 const id=String(target);if(!id||id===deviceInfo?.id||!autoReconnectPeers.has(id)||manuallyRemovedPeers.has(id)||!navigator.onLine||reconnectingTargets.has(id)||targetReconnectTimers.has(id))return;
 const attempt=reconnectAttempts.get(id)||0;const wait=delay===null?(reconnectBackoffMs[Math.min(attempt,reconnectBackoffMs.length-1)]):Math.max(250,delay);
 reconnectingTargets.add(id);log('debug','peer-session-reconnect-scheduled',{peer:id,attempt:attempt+1,delayMs:wait});
 const timer=setTimeout(async()=>{targetReconnectTimers.delete(id);reconnectingTargets.delete(id);if(!autoReconnectPeers.has(id)||manuallyRemovedPeers.has(id)||!navigator.onLine)return;const current=sessions.get(id);if(current?.connection?.open&&current.remoteDevice?.id===id&&current.lastHelloAckDeviceId===id&&(current.remoteCapabilities?.includes('heartbeat-v1')?Date.now()-(current.lastPongAt||0)<22000:current.health==='connected')){if(peer?.open)current.health='connected';reconnectAttempts.delete(id);return;}try{await connectToTarget(id,12000,'automatic');reconnectAttempts.delete(id);log('info','peer-session-restored',{peer:id});}catch(e){const nextAttempt=attempt+1;reconnectAttempts.set(id,nextAttempt);const expected=/peer-unavailable|não foi possível|não concluiu|tempo limite|timeout/i.test(String(e.message||''));log(expected?'info':'warning','peer-session-reconnect-failed',{peer:id,attempt:nextAttempt,message:e.message,nextDelayMs:reconnectBackoffMs[Math.min(nextAttempt,reconnectBackoffMs.length-1)]});scheduleTargetReconnect(id);}},wait);targetReconnectTimers.set(id,timer);
}
async function waitForPeerOpen(timeout=45000,targetId=null,cancelToken=null){
 const started=Date.now();let nextAttempt=0;
 while(Date.now()-started<timeout){if(targetId!==null)assertConnectionNotCancelled(targetId,cancelToken);if(peer?.open&&!peer.destroyed)return true;if(!peer||peer.destroyed)throw new Error('O serviço de conexão foi encerrado.');if(Date.now()>=nextAttempt){schedulePeerReconnect();nextAttempt=Date.now()+4000;}await new Promise(resolve=>setTimeout(resolve,250));}
 if(targetId!==null)assertConnectionNotCancelled(targetId,cancelToken);
 throw new Error('O servidor de sinalização não voltou a ficar disponível. O TransferLab continuará tentando automaticamente.');
}
async function connectToTargetInternal(target,timeout=45000,intent='manual'){
 const attemptId=crypto.randomUUID();
 const id=String(target||'').trim();if(!id)throw new Error('Informe o código permanente do destino.');if(manuallyRemovedPeers.has(id)&&intent==='manual')await allowPeerAgain(id);if(manuallyRemovedPeers.has(id))throw new Error('Este dispositivo foi removido. Use Conectar ou Reconectar para adicioná-lo novamente.');const cancelToken=connectionCancelTokens.get(id)||0;log('info','connection-attempt-started',{attemptId,targetPeerId:id,source:intent,timeoutMs:timeout});if(id===deviceInfo.id)throw new Error('Este é o código deste computador.');autoReconnectPeers.add(id);const rememberedName=settings?.deviceAliases?.[id]||(settings?.knownDevices||[]).find(item=>item.id===id)?.name||id;await rememberPeer(id,rememberedName,true).catch(e=>log('warning','remember-peer-failed',{peer:id,message:e.message}));assertConnectionNotCancelled(id,cancelToken);
 let current=sessions.get(id);
 if(current&&current.connection?.open&&current.remoteDevice?.id===id&&current.lastHelloAckDeviceId===id&&(current.remoteCapabilities?.includes('heartbeat-v1')?Date.now()-(current.lastPongAt||0)<22000:current.health==='connected')){if(peer?.open)current.health='connected';selectSession(current);return current;}
 if(current){const stale=current.connection;releaseConnection(stale,'Sessão antiga descartada antes de reconectar.');try{stale.close();}catch{}}
 await waitForPeerOpen(45000,id,cancelToken);assertConnectionNotCancelled(id,cancelToken);current=attach(createOutgoingConnection(id,intent));
 try{const found=await waitForRemote(id,timeout,current,cancelToken);assertConnectionNotCancelled(id,cancelToken);if(!found)throw new Error('O destino não concluiu a identificação dentro do prazo.');selectSession(found);await waitForHelloAck(id,12000,found,cancelToken);return found;}catch(error){const pending=sessions.get(id);if(pending===current){try{current.connection.close();}catch{}releaseConnection(current.connection,'A tentativa de conexão não foi confirmada; sessão descartada.');}else if(pending){log('warning','connection-attempt-kept-replacement',{peer:id,message:error.message,open:!!pending.connection?.open,identified:pending.remoteDevice?.id===id});}log('warning','connection-attempt-failed',{attemptId,targetPeerId:id,message:error.message,peerOpen:!!peer?.open});throw error;}
}
function connectToTarget(target,timeout=45000,intent='manual'){const id=String(target||'').trim();if(!id)return Promise.reject(new Error('Informe o código permanente do destino.'));const pending=connectionAttempts.get(id);if(intent==='automatic'&&pending)return pending;if(intent==='manual'){const active=sessions.get(id);const activeReady=!!(active?.connection?.open&&active.remoteDevice?.id===id&&active.lastHelloAckDeviceId===id&&active.health!=='lost');if(!activeReady&&(pending||targetReconnectTimers.has(id)||reconnectingTargets.has(id))){autoReconnectPeers.delete(id);cancelTargetReconnect(id);}}let tracked;const operation=connectToTargetInternal(id,timeout,intent);tracked=operation.finally(()=>{if(connectionAttempts.get(id)===tracked)connectionAttempts.delete(id);});connectionAttempts.set(id,tracked);return tracked;}
async function waitForHelloAck(targetId,timeout=12000,session=sessions.get(String(targetId)),cancelToken=null){
 const started=Date.now();while(Date.now()-started<timeout){assertConnectionNotCancelled(String(targetId),cancelToken);if(session?.lastHelloAckDeviceId===targetId)return true;if(!session?.connection?.open)throw new Error('O canal foi encerrado antes da confirmação de retorno.');await new Promise(resolve=>setTimeout(resolve,100));}
 assertConnectionNotCancelled(String(targetId),cancelToken);
 throw new Error('O canal abriu, mas o destino não confirmou a comunicação de retorno.');
}
$('connectBtn').onclick=async()=>{const id=$('remoteId').value.trim();if(!id)return toast('Informe o código permanente do destino.');if(id===deviceInfo.id)return toast('Este é o código deste computador.');await allowPeerAgain(id);autoReconnectPeers.add(id);const button=$('connectBtn');button.disabled=true;button.textContent='Conectando…';try{const session=await connectToTarget(id,45000);selectSession(session);toast('Conexão estabelecida com '+(session.remoteDevice?.name||id)+'.');}catch(e){log('error','connect-start-failed',{targetPeerId:id,message:e.message});toast('Não foi possível conectar: '+e.message);}finally{button.disabled=false;button.textContent='Conectar';}};
$('chooseFiles').onclick=async()=>{files=await window.transferAPI.pickFiles();renderFiles();};
function renderFiles(){$('selectedFiles').textContent=files.length?files.map(f=>f.name+' ('+fmt(f.size)+')').join(' · '):'';$('sendBtn').disabled=!(selectedSession?.connection?.open&&selectedSession?.remoteDevice&&selectedSession?.lastHelloAckDeviceId===selectedSession.remoteDevice.id&&selectedSession?.health!=='lost'&&files.length);}
$('sendBtn').onclick=async()=>{const session=selectedSession;if(!session?.connection?.open||!session.remoteDevice||session.lastHelloAckDeviceId!==session.remoteDevice.id||session.health==='lost')return toast('Aguarde a confirmação da conexão na aba Dispositivos.');const sourceList=files;const batch=sourceList.slice();if(!batch.length)return;$('sendBtn').disabled=true;try{for(const file of batch)await sendFile(file,session.connection);if(files===sourceList)files=[];renderFiles();}catch(e){console.error(e);await log('error','transfer-failed',{peer:session.remoteDevice?.id,message:e.message,stack:e.stack});toast('Transferência interrompida: '+e.message);}finally{renderFiles();}};
async function sendFile(file,connection){
 const session=sessionFor(connection);if(!connection?.open||!session?.remoteDevice||session.lastHelloAckDeviceId!==session.remoteDevice.id||session.health==='lost')throw new Error('Conexão indisponível ou ainda sem confirmação de retorno.');
 const id=crypto.randomUUID(),ui=row(file.name,file.size,'send',session.remoteDevice.name);session.transferIds.add(id);
 expectedSizes.set(id,file.size);
 window.transferAPI.transferDialog({transferId:id,direction:'send',name:file.name,detail:fmt(file.size)+' · '+session.remoteDevice.name,percent:0,status:'Verificando arquivo'}).catch(()=>{});
 try{
  const sha256=await window.transferAPI.hashFile(file.path,{size:file.size,mtimeMs:file.mtimeMs});if(cancelledTransfers.has(id))throw new Error('Transferência cancelada pelo usuário.');
  const accepted=waitFor(pendingAccept,id,90000);
  safeSend(connection,{type:'file-start',protocol:4,id,name:file.name,size:file.size});
  if(!(await accepted)){const reason=rejectionReasons.get(id);rejectionReasons.delete(id);throw new Error(cancelledTransfers.has(id)?'Transferência cancelada pelo usuário.':!connection.open?'Conexão perdida antes da confirmação do recebimento.':reason?'O receptor recusou o arquivo: '+reason:'O receptor não confirmou o início do arquivo em 90 segundos.');}
  let offset=0;
  while(offset<file.size){
   if(!connection.open)throw new Error('Conexão perdida durante o envio.');
   const length=Math.min(CHUNK,file.size-offset);
   const chunk=await window.transferAPI.readChunk(file.path,offset,length,{size:file.size,mtimeMs:file.mtimeMs});if(cancelledTransfers.has(id))throw new Error('Transferência cancelada pelo usuário.');
   if(!chunk?.byteLength)throw new Error('Falha ao ler arquivo de origem em '+offset+' bytes.');
   const key=id+':'+offset,ack=waitFor(pendingChunk,key,45000);
   safeSend(connection,{type:'file-chunk',protocol:4,id,offset,data:encodeBase64(chunk)});
   if(!(await ack))throw new Error(cancelledTransfers.has(id)?'Transferência cancelada pelo usuário.':!connection.open?'Conexão perdida durante o envio do arquivo.':'O receptor não confirmou o bloco iniciado em '+offset+' bytes.');
   offset+=chunk.byteLength;
   const pct=file.size?Math.floor(offset/file.size*100):100;
   ui.bar.style.width=pct+'%';ui.pct.textContent=pct+'%';ui.meta.textContent=fmt(file.size)+' · Blocos gravados e confirmados';window.transferAPI.transferDialog({transferId:id,direction:'send',name:file.name,detail:fmt(file.size),percent:pct,status:'Enviando com verificação de integridade'}).catch(()=>{});
  }
  const completed=waitFor(pendingComplete,id,90000);
  safeSend(connection,{type:'file-end',protocol:4,id,sha256});
  if(!(await completed))throw new Error(cancelledTransfers.has(id)?'Transferência cancelada pelo usuário.':!connection.open?'Conexão perdida antes da confirmação final.':'O receptor não confirmou a gravação final; arquivo não será considerado enviado.');
  ui.bar.style.width='100%';ui.pct.textContent='100%';ui.meta.textContent=fmt(file.size)+' · Recebimento confirmado pelo destino';window.transferAPI.transferDialog({transferId:id,direction:'send',name:file.name,detail:fmt(file.size),percent:100,status:'Enviado e validado',done:true}).catch(()=>{});
  await log('info','transfer-sent-confirmed',{name:file.name,size:file.size,remoteDeviceId:session.remoteDevice?.id||null});
  await saveTransferHistory({direction:'send',status:'success',name:file.name,size:file.size,sourcePath:file.path,remoteDeviceId:session?.remoteDevice?.id||null});
 }catch(error){
  if(connection?.open){try{safeSend(connection,{type:'file-abort',protocol:4,id,reason:String(error.message||error).slice(0,300)});}catch{}}
  const wasCancelled=cancelledTransfers.has(id);ui.pct.textContent=wasCancelled?'Cancelado':'Falha';ui.meta.textContent=fmt(file.size)+' · '+(wasCancelled?'Envio cancelado':'Envio interrompido');await saveTransferHistory({direction:'send',status:'failed',name:file.name,size:file.size,sourcePath:file.path,remoteDeviceId:session?.remoteDevice?.id||null,error:wasCancelled?'Cancelado pelo usuário':error.message,technical:error.stack||error.message});window.transferAPI.transferDialog({transferId:id,direction:'send',name:file.name,detail:fmt(file.size),percent:0,status:wasCancelled?'Transferência cancelada':error.message||'Falha no envio',failed:true}).catch(()=>{});
  throw error;
 }finally{
  expectedSizes.delete(id);rejectionReasons.delete(id);session.transferIds.delete(id);cancelledTransfers.delete(id);
  for(const map of [pendingAccept,pendingComplete]){const resolve=map.get(id);if(resolve)resolve(false);}
  for(const [key,resolve] of pendingChunk){if(key.startsWith(id+':'))resolve(false);}
 }
}
async function handleData(data,connection){
 if(!data||typeof data!=='object')return;const session=sessionFor(connection);if(!session)return;
 if(data.type==='hello'){
  log('debug','remote-hello-received',{peer:connection.peer,protocol:data.protocol||null,capabilities:Array.isArray(data.capabilities)?data.capabilities:[]});
  if(data.device&&typeof data.device.id==='string'){
   if(String(connection.peer)!==String(data.device.id)){log('warning','peer-identity-mismatch',{peer:connection.peer,reportedId:data.device.id});try{connection.close();}catch{}return;}
   session.remoteDevice={id:data.device.id,name:String(settings?.deviceAliases?.[data.device.id]||data.device.name||'Dispositivo'),reportedName:String(data.device.name||'Dispositivo'),version:data.device.version||null,protocol:data.protocol||null};session.remoteCapabilities=Array.isArray(data.capabilities)?data.capabilities:[];const knownPreference=(settings?.knownDevices||[]).find(item=>String(item.id)===String(data.device.id))?.autoReconnect;const shouldAutoReconnect=knownPreference===undefined?true:knownPreference!==false;if(shouldAutoReconnect&&!manuallyRemovedPeers.has(String(data.device.id)))autoReconnectPeers.add(String(data.device.id));else autoReconnectPeers.delete(String(data.device.id));await rememberPeer(data.device.id,session.remoteDevice.name||data.device.id,shouldAutoReconnect).catch(e=>log('warning','remember-peer-failed',{peer:data.device.id,message:e.message}));
   clearTimeout(session.handshakeTimer);safeSend(connection,{type:'hello-ack',protocol:4,deviceId:deviceInfo.id});log('debug','local-hello-ack-sent',{peer:connection.peer,deviceId:deviceInfo.id});
   const token=settings?.peerTokens?.[session.remoteDevice.id];if(token)safeSend(connection,{type:'auth',protocol:4,deviceId:deviceInfo.id,token});
   if(!selectedSession||selectedSession===session)selectSession(session);else{renderSessions();setConnected(!!selectedSession?.connection?.open);}
   log('info','remote-device-identified',{deviceId:session.remoteDevice.id,name:session.remoteDevice.name,protocol:data.protocol||null});
  }return;
 }
 if(data.type==='hello-ack'){session.lastHelloAckDeviceId=data.deviceId||null;if(selectedSession===session){window.transferLastHelloAckDeviceId=session.lastHelloAckDeviceId;setConnected(!!session.connection.open);renderFiles();}renderSessions();log('info','remote-hello-ack',{deviceId:data.deviceId||null});return;}
 if(data.type==='manual-disconnect'){const id=String(connection.peer);autoReconnectPeers.delete(id);reconnectAttempts.delete(id);cancelTargetReconnect(id);await rememberPeer(id,session.remoteDevice?.name||id,false).catch(()=>{});log('info','remote-manual-disconnect',{peer:id});try{connection.close();}catch{}releaseConnection(connection,'O outro computador solicitou desconexão manual.',false);return;}
 if(data.type==='auth'){
  const trusted=(settings?.trustedDevices||[]).find(item=>item.id===session.remoteDevice?.id);
  session.authenticated=!!trusted?.token&&trusted.token===data.token&&data.deviceId===session.remoteDevice?.id;
  if(selectedSession===session)remoteAuthenticated=session.authenticated;
  await log(session.authenticated?'info':'warning',session.authenticated?'trusted-device-authenticated':'trusted-device-auth-failed',{deviceId:session.remoteDevice?.id||null});return;
 }
 if(data.type==='trust-grant'){
  if(typeof data.receiverId==='string'&&typeof data.token==='string'){await window.transferAPI.storePeerToken(data.receiverId,data.token);settings=await window.transferAPI.getSettings();toast('Autorização segura salva para o destino.');}return;
 }
 if(data.type==='file-abort'){
  if(session.incoming&&data.id===session.incoming.id){const current=session.incoming;session.incoming=null;await window.transferAPI.saveAbort(current.path);current.ui.pct.textContent='Cancelado';current.ui.meta.textContent=fmt(current.size)+' · Remetente interrompeu o envio';window.transferAPI.transferDialog({transferId:current.id,direction:'receive',name:current.name,detail:fmt(current.size),percent:0,status:'Transferência cancelada · parcial removido',failed:true}).catch(()=>{});await saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:session.remoteDevice?.id||null,error:'O remetente interrompeu a transferência.',technical:String(data.reason||'unknown')});}
  if(session.transferIds.has(data.id)){cancelledTransfers.add(data.id);rejectionReasons.set(data.id,String(data.reason||'cancelled'));resolvePending(pendingAccept,data.id,false);resolvePending(pendingComplete,data.id,false);for(const [key] of pendingChunk)if(key.startsWith(data.id+':'))resolvePending(pendingChunk,key,false);}
  return;
 }
 if(data.type==='file-start'){
  if(session.incoming){safeSend(connection,{type:'file-reject',id:data.id,reason:'busy'});return;}
  if(typeof data.id!=='string'||typeof data.name!=='string'||!Number.isSafeInteger(data.size)||data.size<0){safeSend(connection,{type:'file-reject',id:data.id,reason:'invalid-metadata'});return;}
  const trusted=!!session.authenticated&&(settings?.trustedDevices||[]).some(item=>item.id===session.remoteDevice?.id);
  const target=await window.transferAPI.saveStart(data.name,trusted,session.remoteDevice?.id||'');
  if(!target){safeSend(connection,{type:'file-reject',id:data.id,reason:'cancelled'});toast('Recebimento cancelado para '+(session.remoteDevice?.name||'dispositivo')+'.');return;}
  session.incoming={id:data.id,name:data.name,size:data.size,path:target.path,finalPath:target.finalPath,received:0,ui:row(data.name,data.size,'receive',session.remoteDevice?.name||'Dispositivo')};
  window.transferAPI.transferDialog({transferId:data.id,direction:'receive',name:data.name,detail:fmt(data.size)+' · '+(session.remoteDevice?.name||'Dispositivo'),percent:0,status:'Recebendo arquivo'}).catch(()=>{});
  safeSend(connection,{type:'file-accept',id:data.id});await log('info','transfer-accepted',{peer:session.remoteDevice?.id,name:data.name,size:data.size,autoReceive:trusted});return;
 }
 if(data.type==='file-accept'){resolvePending(pendingAccept,data.id,true);return;}
 if(data.type==='file-reject'){
  expectedSizes.delete(data.id);resolvePending(pendingAccept,data.id,false);resolvePending(pendingComplete,data.id,false);
  for(const [key] of pendingChunk)if(key.startsWith(data.id+':'))resolvePending(pendingChunk,key,false);
  rejectionReasons.set(data.id,String(data.reason||'unknown'));if(['cancelled','cancelled-by-recipient','cancelled-by-sender'].includes(String(data.reason||'')))cancelledTransfers.add(data.id);await log('warning','remote-rejected-transfer',{peer:session.remoteDevice?.id,id:data.id,reason:data.reason||'unknown'});return;
 }
 if(data.type==='file-chunk'){
  const current=session.incoming;
  if(!current||data.id!==current.id||typeof data.data!=='string'){safeSend(connection,{type:'file-chunk-ack',id:data.id,offset:data.offset,ok:false});return;}
  const buffer=decodeBase64(data.data);
  if(data.offset!==current.received||current.received+buffer.byteLength>current.size){safeSend(connection,{type:'file-chunk-ack',id:data.id,offset:data.offset,ok:false});throw new Error('Bloco fora de ordem ou tamanho inválido.');}
  await window.transferAPI.saveChunk(current.path,buffer,data.offset);current.received+=buffer.byteLength;
  const pct=current.size?Math.floor(current.received/current.size*100):100;current.ui.bar.style.width=pct+'%';current.ui.pct.textContent=pct+'%';current.ui.meta.textContent=fmt(current.size)+' · '+(session.remoteDevice?.name||'Dispositivo')+' · Gravado no disco';
  window.transferAPI.transferDialog({transferId:current.id,direction:'receive',name:current.name,detail:fmt(current.size)+' · '+(session.remoteDevice?.name||'Dispositivo'),percent:pct,status:'Recebendo e gravando'}).catch(()=>{});
  safeSend(connection,{type:'file-chunk-ack',id:data.id,offset:data.offset,ok:true,received:current.received});return;
 }
 if(data.type==='file-chunk-ack'){resolvePending(pendingChunk,data.id+':'+data.offset,!!data.ok);return;}
 if(data.type==='file-end'){
  const current=session.incoming;if(!current||data.id!==current.id)return;
  if(current.received!==current.size){safeSend(connection,{type:'file-reject',id:current.id,reason:'size-mismatch'});await window.transferAPI.saveAbort(current.path);current.ui.pct.textContent='Falha';await saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:session.remoteDevice?.id||null,error:'size-mismatch',technical:'O tamanho recebido não corresponde ao tamanho anunciado pelo remetente.'});session.incoming=null;return;}
  const result=await window.transferAPI.saveFinish(current.path,current.finalPath,current.size,data.sha256);
  if(result.ok&&result.size===current.size){current.ui.bar.style.width='100%';current.ui.pct.textContent='100%';current.ui.meta.textContent=fmt(result.size)+' · Recebido de '+(session.remoteDevice?.name||'dispositivo')+' · SHA-256 validado';window.transferAPI.transferDialog({transferId:current.id,direction:'receive',name:current.name,detail:fmt(result.size),percent:100,status:'Recebido e validado',done:true}).catch(()=>{});safeSend(connection,{type:'file-complete',id:current.id,size:result.size});toast('Arquivo recebido de '+(session.remoteDevice?.name||'dispositivo')+': '+current.name);await log('info','transfer-received-confirmed',{name:current.name,size:result.size,path:result.path,remoteDeviceId:session.remoteDevice?.id||null});await saveTransferHistory({direction:'receive',status:'success',name:current.name,size:result.size,remoteDeviceId:session.remoteDevice?.id||null});}
  else{await window.transferAPI.saveAbort(current.path);safeSend(connection,{type:'file-reject',id:current.id,reason:result.reason||'write-failed'});current.ui.pct.textContent='Falha';await saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:session.remoteDevice?.id||null,error:result.reason||'write-failed',technical:'Falha ao validar o arquivo recebido.'});window.transferAPI.transferDialog({transferId:current.id,direction:'receive',name:current.name,detail:fmt(current.size),percent:0,status:'Falha na validação do arquivo',failed:true}).catch(()=>{});}
  session.incoming=null;return;
 }
 if(data.type==='file-complete'){const expected=expectedSizes.get(data.id);expectedSizes.delete(data.id);resolvePending(pendingComplete,data.id,Number(data.size)===expected);return;}
}
async function waitForRemote(targetId,timeout=45000,initialSession=null,cancelToken=null){
 const id=String(targetId),started=Date.now();let lastSession=null,initialCloseLogged=false;
 while(Date.now()-started<timeout){
  assertConnectionNotCancelled(id,cancelToken);
  const session=sessions.get(id);
  if(session&&!session.released&&session.connection?.open&&session.remoteDevice?.id===id)return session;
  if(session!==lastSession){
   lastSession=session;
   if(session)log('info','connection-candidate-changed',{peer:id,open:!!session.connection?.open,identified:session.remoteDevice?.id===id,health:session.health,isReplacement:session!==initialSession});
  }
  if(initialSession&&(initialSession.released||!initialSession.connection?.open)&&!initialCloseLogged){
   initialCloseLogged=true;
   log('warning','initial-connection-candidate-closed-waiting-for-replacement',{peer:id,elapsedMs:Date.now()-started,iceState:(initialSession.connection.peerConnection||initialSession.connection._peerConnection)?.iceConnectionState||null});
  }
  await new Promise(resolve=>setTimeout(resolve,200));
 }
 assertConnectionNotCancelled(id,cancelToken);
 const last=sessions.get(id);
 const pc=last?.connection?.peerConnection||last?.connection?._peerConnection;
 log('error','remote-identification-timeout',{peer:id,timeoutMs:timeout,initialCandidateClosed:!!(initialSession&&(initialSession.released||!initialSession.connection?.open)),replacementPresent:!!(last&&last!==initialSession&&!last.released),iceConnectionState:pc?.iceConnectionState||null,connectionState:pc?.connectionState||null,iceGatheringState:pc?.iceGatheringState||null});
 throw new Error('O destino não concluiu a identificação em '+Math.round(timeout/1000)+' segundos. Verifique se o TransferLab está aberto nos dois computadores; o diagnóstico agora registra a negociação ICE completa.');
}
async function cancelTransferById(transferId){const id=String(transferId||'');if(!id)return;for(const session of sessions.values()){if(session.incoming?.id===id){const current=session.incoming;session.incoming=null;try{safeSend(session.connection,{type:'file-abort',protocol:4,id,reason:'cancelled-by-recipient'});safeSend(session.connection,{type:'file-reject',protocol:4,id,reason:'cancelled'});}catch{}await window.transferAPI.saveAbort(current.path);current.ui.pct.textContent='Cancelado';current.ui.meta.textContent=fmt(current.size)+' · Recebimento cancelado';await saveTransferHistory({direction:'receive',status:'failed',name:current.name,size:current.size,remoteDeviceId:session.remoteDevice?.id||null,error:'Cancelado pelo usuário no computador receptor.',technical:'O arquivo parcial foi removido.'});window.transferAPI.transferDialog({transferId:id,direction:'receive',name:current.name,detail:fmt(current.size),percent:0,status:'Recebimento cancelado · parcial removido',failed:true}).catch(()=>{});return;}if(session.transferIds.has(id)){cancelledTransfers.add(id);try{safeSend(session.connection,{type:'file-abort',protocol:4,id,reason:'cancelled-by-sender'});}catch{}resolvePending(pendingAccept,id,false);resolvePending(pendingComplete,id,false);for(const [key] of pendingChunk)if(key.startsWith(id+':'))resolvePending(pendingChunk,key,false);return;}}}
window.transferAPI.onTransferCancel(id=>{cancelTransferById(id).catch(e=>log('error','transfer-cancel-failed',{id,message:e.message}));});
function explainTransferError(message) {
 const value=String(message||'Falha desconhecida');
 if(/receptor recusou.*busy/i.test(value))return 'O computador de destino está ocupado recebendo outro arquivo. Aguarde e tente novamente.';
 if(/receptor recusou.*cancelled/i.test(value))return 'O recebimento foi cancelado no computador de destino. Verifique a confirmação de recebimento.';
 if(/receptor recusou.*invalid-metadata/i.test(value))return 'O destino rejeitou os dados do arquivo. Atualize os dois computadores para a mesma versão.';
 if(/receptor recusou.*size-mismatch/i.test(value))return 'O tamanho do arquivo recebido ficou diferente do original. Tente novamente.';
 if(/receptor recusou.*sha256-mismatch/i.test(value))return 'O arquivo chegou com conteúdo diferente do original. O destino descartou o arquivo por segurança.';
 if(/receptor recusou.*write-failed/i.test(value))return 'O computador de destino não conseguiu gravar o arquivo. Verifique espaço livre e permissões da pasta.';
 if(/90 segundos|confirmou o início/i.test(value))return 'O computador de destino não confirmou o início. Verifique se o TransferLab está aberto e conectado.';
 if(/conexão|canal|connection|peer|sinalização/i.test(value))return 'A conexão entre os computadores foi interrompida ou não ficou disponível.';
 if(/mudou|alterado|estabilidade|origem/i.test(value))return 'O arquivo ainda estava sendo alterado ou mudou durante a leitura. Aguarde a conclusão da gravação e tente novamente.';
 if(/sha-?256|integridade|hash/i.test(value))return 'A verificação de integridade não correspondeu. O arquivo não foi publicado no destino.';
 if(/bloco|bytes|gravação|disco|write/i.test(value))return 'Houve uma falha durante a gravação de um bloco do arquivo.';
 if(/timeout|tempo limite/i.test(value))return 'O tempo de resposta do computador de destino foi excedido.';
 return 'Não foi possível concluir a transferência. Consulte os detalhes técnicos e tente novamente.';
}
async function saveTransferHistory(entry) {
 try { await window.transferAPI.historyRecord(entry); await renderHistory(); }
 catch(error) { await log('error','history-save-failed',{message:error.message}); }
}
async function renderHistory() {
 const host=$('historyList');if(!host)return;
 let items=[];try{items=await window.transferAPI.historyList();}catch(error){host.textContent='Não foi possível carregar o histórico: '+error.message;return;}
 host.innerHTML='';
 if(!items.length){host.className='history-list empty';host.textContent='Nenhuma transferência registrada ainda.';return;}
 host.className='history-list';
 for(const item of items){
  const card=document.createElement('div');card.className='history-item';
  const info=document.createElement('div');const title=document.createElement('b');title.textContent=item.name||'Arquivo';
  const meta=document.createElement('small');meta.textContent=(item.direction==='receive'?'Recebido':'Enviado')+' · '+fmt(item.size||0)+' · '+new Date(item.at).toLocaleString()+(item.retries?' · '+item.retries+' tentativa(s)':'');
  info.append(title,meta);
  const actions=document.createElement('div');actions.className='history-actions';
  const status=document.createElement('span');status.className='history-status '+(item.status==='success'||item.status==='retried'?'success':item.status==='failed'?'failed':'');status.textContent=item.status==='success'?'Concluído':item.status==='retried'?'Reenviado':'Falhou';actions.append(status);
  if(item.direction==='send'&&item.status==='failed'&&item.sourcePath){const retry=document.createElement('button');retry.className='retry-button';retry.textContent='Tentar novamente';retry.onclick=async()=>{retry.disabled=true;retry.textContent='Preparando…';try{const target=item.remoteDeviceId;if(!target)throw new Error('Não há código de destino salvo neste registro. Conecte ao computador novamente.');const session=await connectToTarget(target,45000,'automatic');const file=await window.transferAPI.historyRetryFile(item.id);await sendFile(file,session.connection);await window.transferAPI.historyMarkRetried(item.id);toast('Reenvio concluído.');}catch(error){toast(explainTransferError(error.message));await log('error','manual-retry-failed',{historyId:item.id,message:error.message});}finally{await renderHistory();}};actions.append(retry);}
  card.append(info,actions);
  if(item.status==='failed'&&item.error){const error=document.createElement('div');error.className='history-error';error.textContent=explainTransferError(item.error)+' '+item.error;card.append(error);}
  if(item.technical){const technical=document.createElement('details');technical.className='history-technical';const summary=document.createElement('summary');summary.textContent='Detalhes técnicos';const pre=document.createElement('pre');pre.textContent=item.technical;technical.append(summary,pre);card.append(technical);}
  host.append(card);
 }
}
let latestUpdate=null, updateBusy=false;
async function checkForUpdates(showNoUpdate=false) {
 const button=$('updateButton'),dot=$('updateDot');if(!button)return null;
 button.classList.add('checking');button.title='Verificando atualizações…';
 try {
  const result=await window.transferAPI.checkForUpdates();
  latestUpdate=result;
  button.classList.toggle('available',!!result.available);
  if(dot)dot.style.display=result.available?'block':'none';
  button.title=result.available?'Atualização '+result.version+' disponível':'Verificar atualizações';
  if(result.error){button.title='Falha ao verificar: '+result.error;if(showNoUpdate)toast('Falha ao consultar atualizações: '+result.error);}
  else if(showNoUpdate&&!result.available)toast('Você já está usando a versão mais recente ('+result.currentVersion+').');
  await log('info','update-check-complete',{currentVersion:result.currentVersion,latestVersion:result.version||null,available:!!result.available,error:result.error||null});
  return result;
 } catch(error) {
  button.title='Falha ao verificar atualizações';
  if(showNoUpdate)toast('Não foi possível consultar atualizações: '+error.message);
  await log('warning','update-check-ui-failed',{message:error.message});
  return {available:false,error:error.message};
 } finally {button.classList.remove('checking');}
}
async function handleUpdateButtonClick(){
 const button=$('updateButton');if(!button||updateBusy)return;
 updateBusy=true;button.disabled=true;
 try {
  toast('Verificando atualizações no GitHub…');
  const result=await checkForUpdates(true);
  if(!result||result.error)throw new Error(result?.error||'Não foi possível consultar o GitHub.');
  if(!result.available)return;
  const choice=confirm('TransferLab '+result.version+' está disponível. Deseja baixar, validar e instalar agora? O histórico e as configurações serão preservados.');
  if(!choice)return;
  toast('Baixando o instalador oficial…');
  const downloaded=await window.transferAPI.downloadUpdate(result.assetUrl,result.checksumUrl,result.version,result.assetName,result.assetDigest);
  if(!downloaded?.ok)throw new Error('O download não foi confirmado.');
  toast('Integridade SHA-256 confirmada. Abrindo instalador…');
  const launched=await window.transferAPI.installUpdate();
  if(!launched?.ok)throw new Error('O Windows não confirmou a abertura do instalador.');
 } catch(error) {
  toast('Atualização não concluída: '+error.message);
  await log('error','update-install-failed',{message:error.message,stack:error.stack,release:latestUpdate?.version||null});
 } finally {updateBusy=false;button.disabled=false;}
}
const updateButton=$('updateButton');
if(updateButton)updateButton.addEventListener('click',handleUpdateButtonClick);
async function autoSendFileNow(file){
 let success=false,sendAttempted=false;
 const target=String(file?.targetId||'');
 try{
  const rule=settings?.deviceTransferRules?.[target];
  if(!target||!rule?.monitorFolder)throw new Error('A regra de pasta monitorada desta conexão não está configurada.');
  const session=await connectToTarget(target);
  if(session.remoteDevice?.id!==target)throw new Error('O dispositivo conectado não corresponde ao destino configurado.');
  toast('Enviando para '+(session.remoteDevice?.name||target)+': '+file.name);sendAttempted=true;await sendFile(file,session.connection);success=true;toast('Envio automático confirmado: '+file.name);
 }catch(e){await log('error','automatic-send-failed',{targetId:target,file:file.name,message:e.message});toast('Envio automático falhou: '+explainTransferError(e.message));if(!sendAttempted)await saveTransferHistory({direction:'send',status:'failed',name:file.name,size:file.size,sourcePath:file.path,remoteDeviceId:target,error:e.message,technical:e.stack||e.message});}
 finally{try{await window.transferAPI.folderFileResult(file,success);}catch(e){await log('error','folder-file-ack-failed',{targetId:target,message:e.message});}}
}
$('minimizeWindow').onclick=()=>window.transferAPI.windowControl('minimize');
$('maximizeWindow').onclick=async()=>{const state=await window.transferAPI.windowControl('maximize');$('maximizeWindow').textContent=state?.maximized?'❐':'□';$('maximizeWindow').title=state?.maximized?'Restaurar':'Maximizar';};
window.transferAPI.onWindowMaximized(value=>{$('maximizeWindow').textContent=value?'❐':'□';$('maximizeWindow').title=value?'Restaurar':'Maximizar';});
$('hideWindow').onclick=()=>window.transferAPI.windowControl('hide');
$('refreshHistory').onclick=renderHistory;
$('clearAppData').onclick=async()=>{try{await window.transferAPI.clearAppData();}catch(error){toast('Não foi possível limpar os dados: '+error.message);}};
$('copyId').onclick=async()=>{try{await navigator.clipboard.writeText(deviceInfo?.id||'');toast('Código permanente copiado.');}catch{toast('Não foi possível copiar o código.');}};
$('trustCurrentBtn').onclick=async()=>{const session=selectedSession;if(!session?.remoteDevice||!session.connection.open||session.lastHelloAckDeviceId!==session.remoteDevice.id||session.health==='lost')return;try{settings=await window.transferAPI.getSettings();const token=crypto.randomUUID()+crypto.randomUUID();settings.trustedDevices=await window.transferAPI.trustDevice(session.remoteDevice,token);session.authenticated=true;if(selectedSession===session)remoteAuthenticated=true;safeSend(session.connection,{type:'trust-grant',receiverId:deviceInfo.id,token});renderTrusted();toast(session.remoteDevice.name+' autorizado para enviar arquivos automaticamente.');}catch(e){toast('Não foi possível autorizar: '+e.message);await log('error','trust-device-failed',{message:e.message});}};
function folderSuggestions(){
 const values=[settings?.receiveFolder,...Object.values(settings?.deviceReceiveFolders||{}),...Object.values(settings?.deviceTransferRules||{}).map(rule=>rule?.monitorFolder)].filter(Boolean);
 return [...new Set(values.map(value=>String(value).trim()).filter(Boolean))];
}
async function updateDeviceFolder(targetId,type,folder){
 if(type==='monitor'){
  const rules={...(settings?.deviceTransferRules||{})},current={...(rules[targetId]||{})};
  if(folder)current.monitorFolder=folder;else delete current.monitorFolder;
  if(Object.keys(current).length)rules[targetId]=current;else delete rules[targetId];
  settings=await window.transferAPI.saveSettings({deviceTransferRules:rules});
  const result=await window.transferAPI.startDeviceFolderWatches();
  if(!result.ok){const failed=result.results?.find(item=>item.targetId===targetId&&!item.ok);toast(failed?'Pasta monitorada não iniciada: '+failed.reason:'Configuração salva; verifique a pasta.');}
  else toast(folder?'Monitoramento ativado para esta conexão.':'Monitoramento desativado para esta conexão.');
 }else{
  const folders={...(settings?.deviceReceiveFolders||{})};
  if(folder)folders[targetId]=folder;else delete folders[targetId];
  settings=await window.transferAPI.saveSettings({deviceReceiveFolders:folders});
  toast(folder?'Pasta de recebimento definida para esta conexão.':'Esta conexão usará a pasta padrão.');
 }
 renderSessions();
}
function appendDeviceFolderSettings(card,id){
 const details=document.createElement('details');details.className='device-folders';
 const summary=document.createElement('summary');summary.textContent='Pastas desta conexão';details.append(summary);
 const monitorValue=settings?.deviceTransferRules?.[id]?.monitorFolder||'';
 const receiveValue=settings?.deviceReceiveFolders?.[id]||'';
 const suggestions=folderSuggestions();
 const buildRow=(label,type,current)=>{
  const row=document.createElement('div');row.className='folder-setting-row';
  const heading=document.createElement('div');heading.className='folder-setting-heading';heading.textContent=label;
  const controls=document.createElement('div');controls.className='folder-setting-controls';
  const select=document.createElement('select');select.className='folder-suggestion';
  const placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Sugestões de pastas já cadastradas…';select.append(placeholder);
  suggestions.forEach(value=>{const option=document.createElement('option');option.value=value;option.textContent=value;select.append(option);});
  const apply=document.createElement('button');apply.className='secondary';apply.textContent='Aplicar';apply.disabled=true;
  select.onchange=()=>{apply.disabled=!select.value||select.value===current;};
  apply.onclick=async()=>{if(select.value)await updateDeviceFolder(id,type,select.value);};
  const choose=document.createElement('button');choose.className='secondary';choose.textContent='Escolher…';
  choose.onclick=async()=>{const selected=await window.transferAPI.pickFolder();if(selected)await updateDeviceFolder(id,type,selected);};
  const reset=document.createElement('button');reset.className='text-button';reset.textContent=type==='monitor'?'Desativar':'Padrão';
  reset.onclick=async()=>updateDeviceFolder(id,type,'');
  controls.append(select,apply,choose,reset);
  const pathLabel=document.createElement('small');pathLabel.className='folder-current';pathLabel.textContent=current||(type==='monitor'?'Nenhuma pasta monitorada':'Pasta padrão: '+(settings?.receiveFolder||'Downloads/TransferLab'));
  row.append(heading,controls,pathLabel);return row;
 };
 details.append(buildRow('Envio automático ao detectar arquivos','monitor',monitorValue),buildRow('Destino dos arquivos recebidos','receive',receiveValue));
 card.append(details);
}
function renderSessions(){
 const host=$('connectedDevices');if(!host)return;host.innerHTML='';const list=[...sessions.values()];const offline=(settings?.knownDevices||[]).filter(item=>!sessions.has(String(item.id)));const count=$('deviceCount');if(count)count.textContent=(list.length+offline.length)+' dispositivo(s)';
 if(!list.length&&!offline.length){host.className='empty';host.textContent='Nenhum computador conectado. Você pode conectar vários dispositivos ao mesmo tempo.';return;}
 host.className='device-list';
 for(const session of list){
  const id=String(session.remoteDevice?.id||session.connection.peer);const card=document.createElement('div');card.className='device-card'+(session===selectedSession?' selected':'');
  const info=document.createElement('div');info.className='device-info';const title=document.createElement('b');title.textContent=session.remoteDevice?.name||'Identificando dispositivo…';
  const sub=document.createElement('small');sub.textContent=id+' · '+(session.health==='lost'?'Desconectado':session.health==='degraded'?'Canal ativo · sinalização reconectando':session.connection.open?(session.remoteDevice?(session.lastHelloAckDeviceId===session.remoteDevice.id?(session.remoteCapabilities?.includes('heartbeat-v1')?'Conectado · monitorado':'Conectado'):'Confirmando retorno'):'Identificando'):'Conectando');info.append(title,sub);
  const actions=document.createElement('div');actions.className='device-actions';
  const use=document.createElement('button');use.className='secondary';use.textContent=session===selectedSession?'Selecionado':'Selecionar';use.onclick=()=>selectSession(session);
  const rename=document.createElement('button');rename.className='secondary';rename.textContent='Renomear';rename.onclick=async()=>{if(!session.remoteDevice)return;const name=prompt('Nome para identificar este computador:',session.remoteDevice.name);if(name===null)return;const clean=name.trim().slice(0,80);if(!clean)return toast('Informe um nome válido.');settings.deviceAliases={...(settings.deviceAliases||{}),[id]:clean};settings.knownDevices=(settings.knownDevices||[]).map(item=>item.id===id?{...item,name:clean}:item);settings=await window.transferAPI.saveSettings({deviceAliases:settings.deviceAliases,knownDevices:settings.knownDevices});session.remoteDevice.name=clean;await rememberPeer(id,clean,true);renderSessions();};
  const test=document.createElement('button');test.className='secondary';test.textContent='Testar conexão';test.onclick=async()=>{test.disabled=true;test.textContent='Testando…';try{const tested=await connectToTarget(id,30000);await waitForHelloAck(id,12000,tested);toast('Conexão confirmada com '+(tested.remoteDevice?.name||id)+'.');}catch(error){toast('Falha no teste: '+error.message);await log('error','connection-test-failed',{targetPeerId:id,message:error.message});}finally{test.disabled=false;test.textContent='Testar conexão';}};
  const disconnect=document.createElement('button');disconnect.className='secondary';disconnect.textContent='Desconectar';disconnect.onclick=async()=>{autoReconnectPeers.delete(id);reconnectAttempts.delete(id);try{safeSend(session.connection,{type:'manual-disconnect',deviceId:deviceInfo.id});}catch{}await rememberPeer(id,session.remoteDevice?.name||id,false).catch(()=>{});cancelTargetReconnect(id);toast('Dispositivo desconectado. Use Reconectar quando desejar.');};
  actions.append(use,rename,test,disconnect);card.append(info,actions);appendDeviceFolderSettings(card,id);host.append(card);
 }
 for(const device of offline){
  const id=String(device.id);const card=document.createElement('div');card.className='device-card offline';const info=document.createElement('div');info.className='device-info';const title=document.createElement('b');title.textContent=settings?.deviceAliases?.[id]||device.name||'Dispositivo conhecido';const sub=document.createElement('small');sub.textContent=id+' · '+(autoReconnectPeers.has(id)?'Aguardando conexão automática':'Desconectado');info.append(title,sub);
  const actions=document.createElement('div');actions.className='device-actions';const reconnect=document.createElement('button');reconnect.className='primary';reconnect.textContent='Reconectar';reconnect.onclick=async()=>{reconnect.disabled=true;reconnect.textContent='Conectando…';await allowPeerAgain(id);autoReconnectPeers.add(id);try{await rememberPeer(id,device.name,true);const session=await connectToTarget(id,45000);selectSession(session);toast('Reconectado a '+(session.remoteDevice?.name||device.name)+'.');}catch(e){toast('Não foi possível reconectar: '+e.message);}finally{reconnect.disabled=false;reconnect.textContent='Reconectar';renderSessions();}};
  const rename=document.createElement('button');rename.className='secondary';rename.textContent='Renomear';rename.onclick=async()=>{const name=prompt('Nome para identificar este dispositivo:',device.name||id);if(name===null)return;const clean=name.trim().slice(0,80);if(!clean)return toast('Informe um nome válido.');settings.deviceAliases={...(settings.deviceAliases||{}),[id]:clean};const known=(settings.knownDevices||[]).map(item=>item.id===id?{...item,name:clean}:item);settings=await window.transferAPI.saveSettings({deviceAliases:settings.deviceAliases,knownDevices:known});renderSessions();};
  const forget=document.createElement('button');forget.className='secondary';forget.textContent='Esquecer';forget.onclick=async()=>{manuallyRemovedPeers.add(id);autoReconnectPeers.delete(id);const active=sessions.get(id);if(active){try{safeSend(active.connection,{type:'manual-disconnect',deviceId:deviceInfo.id});}catch{}}cancelTargetReconnect(id);settings.knownDevices=(settings.knownDevices||[]).filter(item=>item.id!==id);const aliases={...(settings.deviceAliases||{})};delete aliases[id];const rules={...(settings.deviceTransferRules||{})};delete rules[id];const receive={...(settings.deviceReceiveFolders||{})};delete receive[id];settings.blockedDevices=[...new Set([...(settings.blockedDevices||[]).map(String),id])];settings=await window.transferAPI.saveSettings({knownDevices:settings.knownDevices,deviceAliases:aliases,deviceTransferRules:rules,deviceReceiveFolders:receive,blockedDevices:settings.blockedDevices});await window.transferAPI.startDeviceFolderWatches().catch(()=>{});renderSessions();};actions.append(rename,reconnect,forget);card.append(info,actions);appendDeviceFolderSettings(card,id);host.append(card);
 }
}
function renderTrusted(){const host=$('trustedList');if(!host)return;host.innerHTML='';(settings?.trustedDevices||[]).forEach(device=>{const item=document.createElement('div');item.className='setting';const label=document.createElement('b');label.textContent=device.name+' · '+device.id;const btn=document.createElement('button');btn.className='secondary';btn.textContent='Remover';btn.onclick=async()=>{settings.trustedDevices=await window.transferAPI.untrustDevice(device.id);renderTrusted();};item.append(label,btn);host.appendChild(item);});}
async function populateSettings(){settings=await window.transferAPI.getSettings();$('receiveFolder').value=settings.receiveFolder||'';$('autoStart').checked=settings.autoStart!==false;$('themeMode').value=settings.theme||'system';$('turnIceServers').value=settings.turnIceServersJson||'[]';applyTheme(settings.theme||'system');$('remoteDeviceLabel').textContent='Nenhum dispositivo selecionado';renderTrusted();renderSessions();}
$('chooseReceiveFolder').onclick=async()=>{const folder=await window.transferAPI.pickFolder();if(folder){settings=await window.transferAPI.saveSettings({receiveFolder:folder});$('receiveFolder').value=folder;renderSessions();toast('Pasta padrão de recebimento atualizada.');}};
$('autoStart').onchange=async()=>{settings=await window.transferAPI.saveSettings({autoStart:$('autoStart').checked});toast('Preferência de inicialização atualizada.');};
function applyTheme(mode){const dark=mode==='dark'||(mode==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.dataset.theme=dark?'dark':'light';}
$('themeMode').onchange=async()=>{settings=await window.transferAPI.saveSettings({theme:$('themeMode').value});applyTheme(settings.theme);toast('Tema atualizado.');};
$('saveTurnServers').onclick=async()=>{
 try{
  const raw=$('turnIceServers').value.trim()||'[]';const parsed=JSON.parse(raw);
  if(!Array.isArray(parsed))throw new Error('A configuração deve ser uma lista JSON de servidores ICE.');
  for(const item of parsed){
   const urls=Array.isArray(item?.urls)?item.urls:[item?.urls];
   if(!urls.length||!urls.some(url=>typeof url==='string'&&/^turns?:/i.test(url)))throw new Error('Cada entrada deve conter uma URL turn: ou turns:.');
   if(typeof item.username!=='string'||!item.username||typeof item.credential!=='string'||!item.credential)throw new Error('Cada servidor TURN precisa de usuário e credencial.');
  }
  settings=await window.transferAPI.saveSettings({turnIceServersJson:JSON.stringify(parsed)});
  $('turnIceServers').value=settings.turnIceServersJson;
  toast('Servidores TURN salvos. Reinicie o TransferLab para aplicar.');
 }catch(error){toast('Configuração TURN inválida: '+error.message);}
};
window.transferAPI.onNativeThemeChanged?.(dark=>{if((settings?.theme||'system')==='system')applyTheme(dark?'dark':'light');});
document.querySelectorAll('.nav').forEach(button=>button.onclick=()=>{document.querySelectorAll('.nav').forEach(item=>item.classList.remove('active'));button.classList.add('active');document.querySelectorAll('.tab').forEach(tab=>tab.classList.remove('visible'));$('tab-'+button.dataset.tab).classList.add('visible');$('pageTitle').textContent=({transfer:'Enviar arquivos',devices:'Dispositivos',history:'Histórico',settings:'Configurações'})[button.dataset.tab];});
init();