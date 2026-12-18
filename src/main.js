const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, screen, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { spawn } = require('child_process');

let win;
let tray = null;
const transferDialogs = new Map();
let isQuitting = false;
const logSessionId = crypto.randomUUID();
let logSequence = 0;
const deviceFolderWatchers = new Map();
const watchPending = new Set();
const watchDelivered = new Map();
const configPath = () => path.join(app.getPath('userData'), 'settings.json');
const identityPath = () => path.join(app.getPath('userData'), 'device-identity.json');
const identityBackupPath = () => path.join(app.getPath('userData'), 'device-identity.backup.json');
const validDeviceId = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
async function persistIdentity(id) { const dir=path.dirname(identityPath()); await fs.promises.mkdir(dir,{recursive:true}); const temp=identityPath()+'.tmp'; await fs.promises.writeFile(temp,JSON.stringify({deviceId:id,schema:1},null,2),'utf8'); try{await fs.promises.copyFile(identityPath(),identityBackupPath());}catch{} await fs.promises.rename(temp,identityPath()); await fs.promises.copyFile(identityPath(),identityBackupPath()).catch(()=>{}); }
async function loadPermanentDeviceId() { const identityFiles=[identityPath(),identityBackupPath()];let identityFileExists=false;for(const file of identityFiles){try{await fs.promises.access(file);identityFileExists=true;const v=JSON.parse(await fs.promises.readFile(file,'utf8'));if(validDeviceId(v.deviceId)){if(file!==identityPath())await persistIdentity(v.deviceId);return v.deviceId;}}catch(error){if(error.code!=='ENOENT')identityFileExists=true;}}if(identityFileExists)throw new Error('A identidade permanente do TransferLab está danificada. O aplicativo foi impedido de gerar outro código. Preserve a pasta de dados e solicite recuperação.');try{const old=JSON.parse(await fs.promises.readFile(configPath(),'utf8'));if(validDeviceId(old.deviceId)){await persistIdentity(old.deviceId);return old.deviceId;}}catch(error){if(error.code!=='ENOENT')throw new Error('As configurações antigas estão danificadas e não foi possível confirmar o código anterior. O TransferLab não criará um novo código automaticamente.');}const id=crypto.randomUUID();await persistIdentity(id);return id; }
const logFile = () => path.join(app.getPath('userData'), 'logs', 'transferlab.log');
const historyFile = () => path.join(app.getPath('userData'), 'history.json');
let downloadedUpdatePath = null;
const defaults = () => ({ deviceId: crypto.randomUUID(), trustedDevices: [], peerTokens: {}, deviceAliases: {}, deviceReceiveFolders: {}, deviceTransferRules: {}, knownDevices: [], blockedDevices: [], theme: 'system', turnIceServersJson: '[]', receiveFolder: path.join(os.homedir(), 'Downloads', 'TransferLab'), autoStart: true, settingsVersion: 5 });
async function readConfig() {
  const permanentId = await loadPermanentDeviceId();
  try {
    const stored = JSON.parse(await fs.promises.readFile(configPath(), 'utf8'));
    const merged = { ...defaults(), ...stored, deviceId: permanentId };
    if ((stored.settingsVersion || 0) < 5) {
      merged.deviceAliases = merged.deviceAliases || {};
      merged.deviceReceiveFolders = merged.deviceReceiveFolders || {};
      merged.deviceTransferRules = merged.deviceTransferRules || {};
      const known = new Map((Array.isArray(merged.knownDevices) ? merged.knownDevices : []).filter(item => item?.id).map(item => [String(item.id), item]));
      for (const item of merged.trustedDevices || []) if (item?.id && !known.has(String(item.id))) known.set(String(item.id), { id: String(item.id), name: String(item.name || item.id), autoReconnect: true });
      for (const [id, name] of Object.entries(merged.deviceAliases || {})) if (id && !known.has(id)) known.set(id, { id, name: String(name || id), autoReconnect: true });
      for (const id of Object.keys(merged.peerTokens || {})) if (id && !known.has(id)) known.set(id, { id, name: id, autoReconnect: true });
      if (merged.autoTargetPeerId && !known.has(String(merged.autoTargetPeerId))) known.set(String(merged.autoTargetPeerId), { id: String(merged.autoTargetPeerId), name: String(merged.autoTargetPeerId), autoReconnect: true });
      if (merged.monitorFolder && merged.autoTargetPeerId) {
        const target = String(merged.autoTargetPeerId);
        merged.deviceTransferRules[target] = { ...(merged.deviceTransferRules[target] || {}), monitorFolder: String(merged.monitorFolder) };
      }
      merged.monitorFolder = '';
      merged.autoTargetPeerId = '';
      merged.knownDevices = [...known.values()];
      merged.settingsVersion = 5;
      await fs.promises.writeFile(configPath(), JSON.stringify(merged, null, 2), 'utf8');
    }
    return merged;
  } catch (error) {
    const initial = { ...defaults(), deviceId: permanentId };
    await fs.promises.mkdir(path.dirname(configPath()), { recursive: true });
    try { await fs.promises.copyFile(configPath(), configPath() + '.corrupt-' + Date.now() + '.bak'); } catch {}
    await fs.promises.writeFile(configPath(), JSON.stringify(initial, null, 2), 'utf8');
    await appendLog({ level: 'error', event: 'settings-recovered-with-identity-preserved', details: { message: error.message, deviceId: permanentId } });
    return initial;
  }
}
let configWriteQueue = Promise.resolve();
function writeConfig(patch) {
  const operation = configWriteQueue.then(async () => {
    const current = await readConfig();
    const next = { ...current, ...patch };
    await fs.promises.mkdir(path.dirname(configPath()), { recursive: true });
    await fs.promises.writeFile(configPath(), JSON.stringify(next, null, 2), 'utf8');
    return next;
  });
  configWriteQueue = operation.catch(() => {});
  return operation;
}
async function cleanupStalePartialFiles(cfg) { const folders = new Set([cfg?.receiveFolder, ...Object.values(cfg?.deviceReceiveFolders || {})].filter(Boolean)); for (const folder of folders) { try { const entries = await fs.promises.readdir(folder, { withFileTypes: true }); for (const entry of entries) { if (entry.isFile() && entry.name.includes('.transferlab-') && entry.name.endsWith('.part')) await fs.promises.rm(path.join(folder, entry.name), { force: true }); } } catch (error) { await appendLog({ level: 'warning', event: 'partial-cleanup-failed', details: { folder, message: error.message } }); } } }
async function readHistory() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(historyFile(), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}
async function writeHistory(items) {
  const file = historyFile();
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  await fs.promises.writeFile(temp, JSON.stringify(items.slice(-500), null, 2), 'utf8');
  await fs.promises.rename(temp, file);
}
let historyQueue = Promise.resolve();
function queueHistoryMutation(task) {
  const operation = historyQueue.then(task);
  historyQueue = operation.catch(() => {});
  return operation;
}
async function addHistory(entry) {
  const record = { id: crypto.randomUUID(), at: new Date().toISOString(), retries: 0, ...entry };
  await queueHistoryMutation(async () => { const items = await readHistory(); items.push(record); await writeHistory(items); });
  return record;
}
function compareVersions(a, b) {
  const aa = String(a).replace(/^v/i, '').split('.').map(Number);
  const bb = String(b).replace(/^v/i, '').split('.').map(Number);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const x = aa[i] || 0, y = bb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
function requestBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    try { if (new URL(url).protocol !== 'https:') return reject(new Error('A atualização exige uma conexão HTTPS.')); } catch { return reject(new Error('Endereço de atualização inválido.')); }
    if (redirects > 5) return reject(new Error('Muitos redirecionamentos ao baixar a atualização.'));
    const requestUrl = new URL(url);
    const accept = requestUrl.hostname === 'api.github.com' ? 'application/vnd.github+json' : 'application/octet-stream';
    https.get(url, { headers: { 'User-Agent': 'TransferLab-Updater', 'Accept': accept } }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        return resolve(requestBuffer(response.headers.location, redirects + 1));
      }
      if (response.statusCode !== 200) { response.resume(); return reject(new Error('Download HTTP ' + response.statusCode)); }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    }).on('error', reject).setTimeout(30000, function(){ this.destroy(new Error('Tempo limite da conexão excedido.')); });
  });
}
async function getLatestRelease() {
  const raw = await requestBuffer('https://api.github.com/repos/LaboratorioPraia/TransferLab/releases/latest');
  const release = JSON.parse(raw.toString('utf8'));
  const releaseVersion = String(release.tag_name || '').replace(/^v/, '');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const universalName = 'TransferLab-Setup-' + releaseVersion + '.exe';
  const asset = assets.find(item => item.name === universalName)
    || (process.arch === 'ia32'
      ? assets.find(item => item.name === 'TransferLab-Setup-' + releaseVersion + '-x86.exe')
      : assets.find(item => item.name === 'TransferLab-Setup-' + releaseVersion + '-x64.exe'));
  const checksum = assets.find(item => item.name === 'SHA256SUMS.txt');
  return {
    version: releaseVersion,
    name: release.name || release.tag_name,
    notes: String(release.body || '').slice(0, 4000),
    url: release.html_url,
    assetName: asset?.name || null,
    assetUrl: asset?.browser_download_url || null,
    assetDigest: asset?.digest || null,
    checksumUrl: checksum?.browser_download_url || null
  };
}
async function readLogs() { try { return (await fs.promises.readFile(logFile(), 'utf8')).trim().split('\n').filter(Boolean).slice(-500).map(line => { try { return JSON.parse(line); } catch { return { raw: line }; } }); } catch { return []; } }
async function migrateHistoryFromLogs() {
  if (fs.existsSync(historyFile())) return;
  const logs = await readLogs();
  const migrated = [];
  for (const item of logs) {
    const details = item.details || {};
    if (item.event === 'transfer-sent-confirmed') {
      migrated.push({ id: crypto.randomUUID(), at: item.at || new Date().toISOString(), direction: 'send', status: 'success', name: String(details.name || 'Arquivo'), size: Number(details.size) || 0, sourcePath: null, remoteDeviceId: String(details.remoteDeviceId || ''), error: '', technical: '', migratedFromLog: true });
    } else if (item.event === 'transfer-received-confirmed') {
      migrated.push({ id: crypto.randomUUID(), at: item.at || new Date().toISOString(), direction: 'receive', status: 'success', name: String(details.name || 'Arquivo'), size: Number(details.size) || 0, sourcePath: null, remoteDeviceId: '', error: '', technical: '', migratedFromLog: true });
    } else if (item.event === 'automatic-send-failed') {
      migrated.push({ id: crypto.randomUUID(), at: item.at || new Date().toISOString(), direction: 'send', status: 'failed', name: String(details.file || 'Arquivo'), size: 0, sourcePath: null, remoteDeviceId: '', error: String(details.message || 'Falha no envio automático'), technical: '', migratedFromLog: true });
    }
  }
  await writeHistory(migrated);
  await appendLog({ level: 'info', event: 'history-migrated-from-legacy-logs', details: { imported: migrated.length } });
}
function sanitizeLogValue(value, key = '') {
  if (/^(path|folder|file|filename|sourcePath|finalPath|name)$/i.test(key)) return '[oculto por privacidade]';
  if (Array.isArray(value)) return value.map(item => sanitizeLogValue(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, sanitizeLogValue(childValue, childKey)]));
  if (typeof value === 'string') return value.replace(/[A-Z]:[^\r\n]*/gi, '[caminho local oculto]');
  return value;
}
async function appendLog(entry) {
  const file = logFile();
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size > 5 * 1024 * 1024) {
      const previous = file + '.1';
      await fs.promises.rm(previous, { force: true });
      await fs.promises.rename(file, previous);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const safeEntry = { ...entry, details: sanitizeLogValue(entry.details || null) };
  const record = { at: new Date().toISOString(), sequence: ++logSequence, sessionId: logSessionId, pid: process.pid, appVersion: app.getVersion(), ...safeEntry };
  await fs.promises.appendFile(file, JSON.stringify(record) + '\n', 'utf8');
}
function createTray() {
  if (tray) return;
  const icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAyklEQVR4nM2XwQ2DMAxFU4sdyhrtTjAU3amsUaYop0goiZM4+vnBR4z8HrYVBecGxyOXfC2/PwKyf2aVk0ygwDUiwoJrtaX0Qm8J0RIsiWgE7BDnuF/vwzPv0QFkfLfnOAEPt0jABEJorQRM4L0e0bMaCegIWiTgS2iVmHLFrBtdqpWSo50DKThVQOtmdgSadQuM1gELHC5ghUMFWuBQgRBWuz9dTkLL8lJOwqJA7t7eKzzzPjciZheuLNESDHgk0FsiVXv4z+nwOAEWq1k+NuvrygAAAABJRU5ErkJggg==');
  tray = new Tray(icon);
  tray.setToolTip('TransferLab — monitoramento ativo');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir TransferLab', click: () => { if (win) { win.show(); win.focus(); } } },
    { label: 'Status: em segundo plano', enabled: false },
    { type: 'separator' },
    { label: 'Sair completamente', click: () => { isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
}
function createWindow() {
  win = new BrowserWindow({ width: 1180, height: 820, minWidth: 900, minHeight: 640, backgroundColor: nativeTheme.shouldUseDarkColors ? '#111827' : '#f6f7f9', show: false, frame: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.setMenu(null);
  win.loadFile(path.join(__dirname, 'index.html'));
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.webContents.send('native-theme-updated', nativeTheme.shouldUseDarkColors); });
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  win.on('maximize', () => win.webContents.send('window-maximized', true));
  win.on('unmaximize', () => win.webContents.send('window-maximized', false));
  win.on('close', event => { if (!isQuitting) { event.preventDefault(); win.hide(); } });
  createTray();
}
function showTransferDialog(payload) {
  const key = String(payload.transferId || (String(payload.direction || 'send') + ':' + String(payload.name || 'Arquivo'))).slice(0, 220);
  const safe = JSON.stringify({
    transferId: String(payload.transferId || ''),
    cancelable: !payload.done && !payload.failed,
    direction: payload.direction === 'receive' ? 'receive' : 'send',
    name: String(payload.name || 'Arquivo').slice(0, 180),
    detail: String(payload.detail || ''),
    percent: Math.max(0, Math.min(100, Number(payload.percent) || 0)),
    status: String(payload.status || 'Em andamento').slice(0, 100)
  }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><body style="margin:0;background:#f6f7f9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#202938"><main style="margin:12px;padding:20px 22px;border:1px solid #e7eaf0;border-radius:18px;background:#fff"><div style="font-size:10px;letter-spacing:2px;color:#8c9aaa">TRANSFERLAB · <span id="direction"></span></div><h2 id="name" style="font-size:18px;font-weight:600;margin:12px 0 6px;overflow-wrap:anywhere"></h2><div id="detail" style="font-size:12px;color:#8793a1;margin-bottom:18px"></div><div style="height:6px;border-radius:99px;background:#e9edf3;overflow:hidden"><div id="bar" style="height:100%;width:0;background:#0b43e8;border-radius:20px;transition:width .2s"></div></div><div style="display:flex;justify-content:space-between;align-items:center;margin-top:11px"><b id="status" style="font-size:12px;font-weight:500"></b><strong id="percent" style="font-size:15px;color:#3c55e8"></strong></div><div style="display:flex;justify-content:flex-end;margin-top:16px"><button id="cancel" style="border:0;border-radius:10px;padding:9px 15px;background:#fff0f0;color:#b54747;font:600 11px Inter,Segoe UI,Arial;cursor:pointer">Cancelar transferência</button></div></main><script>let currentTransferId='';function update(p){currentTransferId=p.transferId||'';document.getElementById('direction').textContent=p.direction==='receive'?'RECEBENDO ARQUIVO':'ENVIANDO ARQUIVO';document.getElementById('name').textContent=p.name;document.getElementById('detail').textContent=p.detail;document.getElementById('bar').style.width=p.percent+'%';document.getElementById('percent').textContent=p.percent+'%';document.getElementById('status').textContent=p.status;document.getElementById('cancel').style.display=p.cancelable?'inline-block':'none';}window.update=update;update(${safe});document.getElementById('cancel').onclick=()=>{document.getElementById('cancel').disabled=true;document.getElementById('cancel').textContent='Cancelando…';window.transferAPI.cancelTransfer(currentTransferId).catch(()=>{});};</script></body></html>`;
  let dialog = transferDialogs.get(key);
  if (!dialog || dialog.isDestroyed()) {
    dialog = new BrowserWindow({ width: 470, height: 250, minWidth: 390, minHeight: 220, frame: true, resizable: false, movable: true, minimizable: true, maximizable: false, alwaysOnTop: false, show: false, backgroundColor: '#edf2f5', skipTaskbar: false, title: 'TransferLab · ' + (payload.direction === 'receive' ? 'Recebimento' : 'Envio'), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    transferDialogs.set(key, dialog);
    dialog.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    dialog.once('ready-to-show', () => { if (!dialog.isDestroyed()) dialog.show(); });
    dialog.on('closed', () => transferDialogs.delete(key));
  } else {
    dialog.webContents.executeJavaScript('window.update(' + safe + ')').catch(() => {});
  }
  const previous = transferDialogs.get(key + ':timer');
  if (previous) clearTimeout(previous);
  if (payload.done || payload.failed) {
    const timer = setTimeout(() => { const current = transferDialogs.get(key); if (current && !current.isDestroyed()) current.close(); transferDialogs.delete(key + ':timer'); }, 6500);
    transferDialogs.set(key + ':timer', timer);
  }
}
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
async function applyOptionalCleanInstall(){
  if (process.env.TRANSFERLAB_CLEAN_INSTALL !== '1') return false;
  const dataDirectory = app.getPath('userData');
  await fs.promises.rm(dataDirectory, { recursive: true, force: true });
  await fs.promises.mkdir(dataDirectory, { recursive: true });
  delete process.env.TRANSFERLAB_CLEAN_INSTALL;
  return true;
}
app.whenReady().then(async () => {
  const cleanInstallPerformed = await applyOptionalCleanInstall();
  const cfg = await readConfig();
  nativeTheme.themeSource = ['system', 'light', 'dark'].includes(cfg.theme) ? cfg.theme : 'system';
  await appendLog({ level: 'info', event: 'application-started', details: { theme: cfg.theme || 'system', platform: process.platform, arch: process.arch, cleanInstallPerformed } });
  await cleanupStalePartialFiles(cfg);
  await migrateHistoryFromLogs();
  app.setLoginItemSettings({ openAtLogin: cfg.autoStart !== false, args: ['--hidden'] });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
}
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', () => { isQuitting = true; for (const entry of deviceFolderWatchers.values()) { entry.active = false; try { entry.watcher?.close(); } catch {} clearInterval(entry.poll); } deviceFolderWatchers.clear(); for (const [key, timer] of transferDialogs) { if (key.endsWith(':timer')) clearTimeout(timer); else if (timer && !timer.isDestroyed()) timer.close(); } transferDialogs.clear(); if (tray) { tray.destroy(); tray = null; } });
app.on('window-all-closed', () => {});

ipcMain.handle('window-control', async (_e, action) => { if (!win) return false; if (action === 'minimize') win.minimize(); else if (action === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); } else if (action === 'hide') win.hide(); else if (action === 'close') win.hide(); return { ok: true, maximized: win.isMaximized() }; });
ipcMain.handle('transfer-dialog', async (_e, payload) => { showTransferDialog(payload || {}); return true; });
ipcMain.handle('cancel-transfer', async (_e, transferId) => { if (!win || win.isDestroyed() || !transferId) return false; win.webContents.send('transfer-cancel-request', String(transferId)); return true; });
ipcMain.handle('history-list', async () => (await readHistory()).slice().reverse());
ipcMain.handle('history-record', async (_e, entry) => {
  const safe = {
    direction: entry?.direction === 'receive' ? 'receive' : 'send',
    status: entry?.status === 'success' ? 'success' : 'failed',
    name: String(entry?.name || 'Arquivo').slice(0, 240),
    size: Math.max(0, Number(entry?.size) || 0),
    sourcePath: entry?.direction === 'receive' ? null : (typeof entry?.sourcePath === 'string' ? entry.sourcePath : null),
    remoteDeviceId: String(entry?.remoteDeviceId || '').slice(0, 120),
    error: String(entry?.error || '').slice(0, 1200),
    technical: String(entry?.technical || '').slice(0, 4000)
  };
  return addHistory(safe);
});
ipcMain.handle('history-retry-file', async (_e, id) => {
  const items = await readHistory();
  const item = items.find(x => x.id === id);
  if (!item || item.direction !== 'send' || item.status !== 'failed' || !item.sourcePath) throw new Error('Este registro não possui arquivo de origem disponível para reenvio.');
  const stat = await fs.promises.stat(item.sourcePath);
  if (!stat.isFile()) throw new Error('O arquivo original não está mais disponível.');
  return { path: item.sourcePath, name: item.name, size: stat.size, mtimeMs: stat.mtimeMs };
});
ipcMain.handle('history-mark-retried', async (_e, id) => queueHistoryMutation(async () => {
  const items = await readHistory();
  const item = items.find(x => x.id === id);
  if (!item) return false;
  item.retries = (Number(item.retries) || 0) + 1;
  item.lastRetryAt = new Date().toISOString();
  item.status = 'retried';
  await writeHistory(items);
  return true;
}));
ipcMain.handle('clear-app-data', async () => {
  const answer = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Cancelar', 'Apagar dados e reiniciar'], defaultId: 0, cancelId: 0, title: 'Instalação limpa', message: 'Apagar configurações, dispositivos confiáveis, histórico e logs?', detail: 'Os arquivos já recebidos nas pastas escolhidas não serão apagados. Esta ação não pode ser desfeita.' });
  if (answer.response !== 1) return { canceled: true };
  await Promise.all([configPath(), historyFile(), path.dirname(logFile())].map(target => fs.promises.rm(target, { recursive: true, force: true })));
  app.relaunch();
  app.exit(0);
  return { canceled: false };
});
ipcMain.handle('check-for-updates', async () => {
  try {
    const release = await getLatestRelease();
    return { ...release, available: !!release.assetUrl && !!release.checksumUrl && compareVersions(release.version, app.getVersion()) > 0, currentVersion: app.getVersion() };
  } catch (error) {
    await appendLog({ level: 'warning', event: 'update-check-failed', details: { message: error.message } });
    return { available: false, error: error.message, currentVersion: app.getVersion() };
  }
});
ipcMain.handle('download-update', async (_e, assetUrl, checksumUrl, expectedVersion, selectedAssetName, releaseAssetDigest) => {
  if (typeof assetUrl !== 'string' || !assetUrl.startsWith('https://github.com/')) throw new Error('Endereço de atualização inválido.');
  if (typeof checksumUrl !== 'string' || !checksumUrl.startsWith('https://github.com/')) throw new Error('Manifesto SHA-256 inválido ou ausente.');
  const version = String(expectedVersion || '').replace(/^v/, '');
  const expectedName = String(selectedAssetName || '');
  const allowedNames = ['TransferLab-Setup-' + version + '.exe', 'TransferLab-Setup-' + version + '-x64.exe', 'TransferLab-Setup-' + version + '-x86.exe'];
  if (!allowedNames.includes(expectedName)) throw new Error('O nome do instalador selecionado não corresponde à versão consultada.');
  if (process.arch === 'ia32' && expectedName.endsWith('-x64.exe')) throw new Error('O instalador x64 não é compatível com este Windows 32 bits.');
  const tempPath = path.join(app.getPath('temp'), expectedName);
  const buffer = await requestBuffer(assetUrl);
  if (buffer.length < 1024 * 1024 || buffer.subarray(0, 2).toString('ascii') !== 'MZ') throw new Error('O instalador baixado é inválido ou está incompleto.');
  const sums = (await requestBuffer(checksumUrl)).toString('utf8').replace(/^\uFEFF/, '');
  const line = sums.split(/\r?\n/).map(value => value.trim()).find(value => {
    const match = value.match(/^([a-f0-9]{64})\s+\*?(.+?)\s*$/i);
    return match && match[2] === expectedName;
  });
  const manifestHash = line ? line.match(/^([a-f0-9]{64})/i)[1].toLowerCase() : null;
  const releaseHash = String(releaseAssetDigest || '').replace(/^sha256:/i, '').toLowerCase();
  if (releaseHash && !/^[a-f0-9]{64}$/.test(releaseHash)) throw new Error('O GitHub informou um digest SHA-256 inválido para o instalador.');
  if (manifestHash && releaseHash && manifestHash !== releaseHash) {
    await appendLog({ level: 'error', event: 'update-checksum-sources-disagree', details: { version, assetName: expectedName, manifestHash, releaseHash } });
    throw new Error('Os códigos SHA-256 publicados pelo GitHub e pelo manifesto não coincidem. A atualização foi bloqueada.');
  }
  const expectedHash = releaseHash || manifestHash;
  if (!expectedHash) throw new Error('Não foi possível localizar o SHA-256 exato do instalador no manifesto ou nos metadados do GitHub.');
  const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (expectedHash !== actualHash) {
    await appendLog({ level: 'error', event: 'update-sha256-mismatch', details: { version, assetName: expectedName, expectedHash, actualHash, manifestHash, releaseHash, downloadedBytes: buffer.length } });
    throw new Error('A verificação SHA-256 falhou para ' + expectedName + '. O instalador foi descartado por segurança.');
  }
  await fs.promises.writeFile(tempPath, buffer);
  downloadedUpdatePath = tempPath;
  await appendLog({ level: 'info', event: 'update-downloaded', details: { version, assetName: expectedName, size: buffer.length, sha256: actualHash, checksumSource: releaseHash ? 'github-release-digest' : 'sha256-manifest' } });
  return { ok: true, path: tempPath, size: buffer.length, assetName: expectedName, sha256: actualHash };
});
ipcMain.handle('install-update', async () => {
  if (!downloadedUpdatePath || !fs.existsSync(downloadedUpdatePath)) throw new Error('Baixe a atualização antes de instalar.');
  if (process.platform !== 'win32') throw new Error('A instalação automática está disponível somente no Windows.');
  const installer = downloadedUpdatePath;
  await new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(installer, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', error => { if (!settled) { settled = true; reject(new Error('O Windows não conseguiu abrir o instalador: ' + error.message)); } });
    child.once('spawn', () => { if (!settled) { settled = true; child.unref(); resolve(); } });
  });
  await appendLog({ level: 'info', event: 'update-installer-launched', details: { installer } });
  setTimeout(() => app.quit(), 900);
  return { ok: true };
});
ipcMain.handle('device-info', async () => { const c = await readConfig(); return { name: os.hostname(), id: c.deviceId, version: app.getVersion(), platform: process.platform, arch: process.arch }; });
ipcMain.handle('get-settings', async () => { const c = await readConfig(); return { ...c, trustedDevices: c.trustedDevices || [] }; });
ipcMain.handle('save-settings', async (_e, patch) => {
  const allowed = {};
  for (const key of ['receiveFolder', 'autoStart', 'deviceAliases', 'deviceReceiveFolders', 'deviceTransferRules', 'knownDevices', 'blockedDevices', 'theme', 'turnIceServersJson']) if (patch && Object.prototype.hasOwnProperty.call(patch, key)) allowed[key] = patch[key];
  if (allowed.theme && !['system', 'light', 'dark'].includes(allowed.theme)) throw new Error('Tema inválido.');
  const c = await writeConfig(allowed);
  app.setLoginItemSettings({ openAtLogin: c.autoStart !== false, args: ['--hidden'] });
  if (allowed.theme) nativeTheme.themeSource = allowed.theme === 'system' ? 'system' : allowed.theme;
  return c;
});
ipcMain.handle('store-peer-token', async (_e, receiverId, token) => { const c = await readConfig(); const peerTokens = { ...(c.peerTokens || {}), [String(receiverId)]: String(token) }; await writeConfig({ peerTokens }); return true; });
ipcMain.handle('trust-device', async (_e, device, token) => {
  if (!device || typeof device.id !== 'string' || !device.id || device.id.length > 100) throw new Error('Identificação inválida.');
  const c = await readConfig();
  const list = (c.trustedDevices || []).filter(x => x.id !== device.id);
  list.push({ id: device.id, name: String(device.name || 'Dispositivo').slice(0, 100), token: String(token || ''), addedAt: new Date().toISOString() });
  await writeConfig({ trustedDevices: list });
  await appendLog({ level: 'info', event: 'trusted-device-added', details: { deviceId: device.id } });
  return list;
});
ipcMain.handle('untrust-device', async (_e, id) => {
  const c = await readConfig();
  const list = (c.trustedDevices || []).filter(x => x.id !== id);
  await writeConfig({ trustedDevices: list });
  return list;
});
ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
async function stopDeviceFolderWatchers() {
  for (const [targetId, entry] of deviceFolderWatchers) {
    entry.active = false;
    try { entry.watcher?.close(); } catch {}
    clearInterval(entry.poll);
    for (const key of [...watchPending]) if (key.startsWith(targetId + '|' + entry.watchToken + '|')) watchPending.delete(key);
  }
  deviceFolderWatchers.clear();
}
async function dispatchMonitoredFile(entry, fileName) {
  if (!entry.active || !fileName) return;
  const name = String(fileName);
  if (name.startsWith('.') || name.startsWith('~') || /\.(part|tmp|temp|crdownload|download|partial)$/i.test(name)) return;
  const full = path.resolve(entry.folder, name);
  if (path.dirname(full) !== path.resolve(entry.folder)) return;
  const key = entry.targetId + '|' + entry.watchToken + '|' + full;
  if (watchPending.has(key)) return;
  watchPending.add(key);
  let dispatched = false;
  try {
    let previous = '', stable = 0;
    for (let i = 0; i < 600 && stable < 30; i++) {
      if (!entry.active) return;
      await new Promise(resolve => setTimeout(resolve, 1000));
      const current = await fs.promises.stat(full);
      if (!current.isFile()) return;
      const signatureNow = current.size + ':' + current.mtimeMs;
      if (signatureNow === previous) stable++; else stable = 0;
      previous = signatureNow;
    }
    if (!entry.active || stable < 30) return;
    const finalStat = await fs.promises.stat(full);
    const signature = finalStat.size + ':' + finalStat.mtimeMs;
    const deliveredKey = entry.targetId + '|' + full;
    if (watchDelivered.get(deliveredKey) === signature) return;
    const handle = await fs.promises.open(full, 'r');
    const probe = Buffer.alloc(1);
    if (finalStat.size > 0) await handle.read(probe, 0, 1, 0);
    const afterRead = await handle.stat();
    await handle.close();
    if (afterRead.size !== finalStat.size || afterRead.mtimeMs !== finalStat.mtimeMs) return;
    if (win && !win.isDestroyed()) {
      win.webContents.send('folder-file-ready', { targetId: entry.targetId, watchToken: entry.watchToken, path: full, name: path.basename(full), size: finalStat.size, mtimeMs: finalStat.mtimeMs, signature });
      dispatched = true;
    }
    await appendLog({ level: 'info', event: 'monitored-file-ready', details: { targetId: entry.targetId, file: path.basename(full) } });
  } catch (error) {
    if (error.code !== 'ENOENT') await appendLog({ level: 'warning', event: 'folder-watch-file-error', details: { targetId: entry.targetId, file: path.basename(full), message: error.message } });
  } finally {
    if (!dispatched) watchPending.delete(key);
  }
}
ipcMain.handle('start-device-folder-watches', async () => {
  const c = await readConfig();
  const desired = new Map(Object.entries(c.deviceTransferRules || {}).filter(([targetId, rule]) => !!targetId && !!String(rule?.monitorFolder || '').trim()).map(([targetId, rule]) => [String(targetId), path.resolve(String(rule.monitorFolder).trim())]));
  const results = [];
  for (const [targetId, entry] of [...deviceFolderWatchers]) {
    const nextFolder = desired.get(targetId);
    if (nextFolder && nextFolder === entry.folder && entry.active) {
      desired.delete(targetId);
      results.push({ targetId, ok: true, folder: entry.folder, retained: true });
      continue;
    }
    entry.active = false;
    try { entry.watcher?.close(); } catch {}
    clearInterval(entry.poll);
    deviceFolderWatchers.delete(targetId);
    for (const key of [...watchPending]) if (key.startsWith(targetId + '|' + entry.watchToken + '|')) watchPending.delete(key);
    if (!nextFolder) desired.delete(targetId);
  }
  for (const [targetId, folder] of desired) {
    try {
      await fs.promises.access(folder, fs.constants.R_OK);
      const entry = { targetId, watchToken: crypto.randomUUID(), folder, watcher: null, poll: null, active: true };
      const baseline = await fs.promises.readdir(entry.folder, { withFileTypes: true });
      for (const item of baseline) if (item.isFile()) {
        const full = path.join(entry.folder, item.name);
        try { const stat = await fs.promises.stat(full); const deliveredKey = entry.targetId + '|' + full; if (!watchDelivered.has(deliveredKey)) watchDelivered.set(deliveredKey, stat.size + ':' + stat.mtimeMs); } catch {}
      }
      entry.watcher = fs.watch(entry.folder, { persistent: true }, (_event, filename) => {
        if (filename) dispatchMonitoredFile(entry, filename.toString()).catch(() => {});
      });
      entry.watcher.on('error', error => appendLog({ level: 'error', event: 'folder-watcher-error', details: { targetId: entry.targetId, folder: entry.folder, message: error.message } }).catch(() => {}));
      entry.poll = setInterval(async () => {
        if (!entry.active) return;
        try {
          const entries = await fs.promises.readdir(entry.folder, { withFileTypes: true });
          for (const item of entries) {
            if (!item.isFile() || item.name.startsWith('.') || item.name.startsWith('~') || /\.(part|tmp|temp|crdownload|download|partial)$/i.test(item.name)) continue;
            const full = path.join(entry.folder, item.name), key = entry.targetId + '|' + entry.watchToken + '|' + full, deliveredKey = entry.targetId + '|' + full;
            if (watchPending.has(key)) continue;
            const stat = await fs.promises.stat(full);
            if (stat.isFile() && watchDelivered.get(deliveredKey) !== stat.size + ':' + stat.mtimeMs) dispatchMonitoredFile(entry, item.name).catch(() => {});
          }
        } catch (error) {
          await appendLog({ level: 'warning', event: 'folder-watch-rescan-failed', details: { targetId: entry.targetId, folder: entry.folder, message: error.message } });
        }
      }, 10000);
      entry.poll.unref?.();
      deviceFolderWatchers.set(targetId, entry);
      results.push({ targetId, ok: true, folder: entry.folder });
      await appendLog({ level: 'info', event: 'device-folder-watch-started', details: { targetId, folder: entry.folder } });
    } catch (error) {
      results.push({ targetId, ok: false, reason: error.message });
      await appendLog({ level: 'warning', event: 'device-folder-watch-not-started', details: { targetId, folder, message: error.message } });
    }
  }
  return { ok: results.every(item => item.ok), active: deviceFolderWatchers.size, results };
});
ipcMain.handle('folder-file-result', async (_e, file, success) => {
  if (!file || typeof file.path !== 'string') return false;
  const full = path.resolve(file.path), targetId = String(file.targetId || ''), deliveredKey = targetId + '|' + full, key = targetId + '|' + String(file.watchToken || '') + '|' + full;
  if (success && typeof file.signature === 'string') watchDelivered.set(deliveredKey, file.signature);
  watchPending.delete(key);
  await appendLog({ level: success ? 'info' : 'warning', event: success ? 'monitored-file-transfer-confirmed' : 'monitored-file-transfer-failed', details: { targetId, file: path.basename(full) } });
  return true;
});
ipcMain.handle('pick-files', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  if (r.canceled) return [];
  return r.filePaths.map(p => { const stat = fs.statSync(p); return { path: p, name: path.basename(p), size: stat.size, mtimeMs: stat.mtimeMs }; });
});
ipcMain.handle('read-chunk', async (_e, filePath, offset, length, expected = null) => {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const before = await fd.stat();
    if (expected && (before.size !== expected.size || before.mtimeMs !== expected.mtimeMs)) throw new Error('O arquivo de origem mudou depois de ser selecionado ou estabilizado. Selecione-o novamente após a gravação terminar.');
    const b = Buffer.alloc(length); const { bytesRead } = await fd.read(b, 0, length, offset);
    const after = await fd.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('O arquivo de origem foi alterado durante a leitura. Envio cancelado para evitar arquivo incompleto.');
    return b.subarray(0, bytesRead);
  } finally { await fd.close(); }
});
ipcMain.handle('hash-file', async (_e, filePath, expected = null) => {
  const before = await fs.promises.stat(filePath);
  if (expected && (before.size !== expected.size || before.mtimeMs !== expected.mtimeMs)) throw new Error('O arquivo mudou antes da verificação de integridade.');
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  const after = await fs.promises.stat(filePath);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('O arquivo mudou durante a verificação de integridade.');
  return hash.digest('hex');
});
ipcMain.handle('save-start', async (_e, name, autoReceive, remoteDeviceId = '') => {
  const safe = String(name || 'arquivo').replace(/[\\/:*?"<>|\x00-\x1F]/g, '_').slice(0, 180) || 'arquivo';
  const c = await readConfig();
  let chosen;
  const deviceFolder = remoteDeviceId && c.deviceReceiveFolders ? c.deviceReceiveFolders[String(remoteDeviceId)] : '';
  const receiveFolder = deviceFolder || c.receiveFolder;
  if (autoReceive && receiveFolder) {
    await fs.promises.mkdir(receiveFolder, { recursive: true });
    const ext = path.extname(safe), base = path.basename(safe, ext);
    chosen = path.join(receiveFolder, safe);
    let i = 1;
    while (fs.existsSync(chosen)) chosen = path.join(receiveFolder, base + ' (' + i++ + ')' + ext);
  } else {
    await appendLog({ level: 'info', event: 'incoming-save-dialog-opened', details: { remoteDeviceId: String(remoteDeviceId || ''), name: safe } });
    const preferredFolder = deviceFolder || c.receiveFolder;
    if (preferredFolder) await fs.promises.mkdir(preferredFolder, { recursive: true });
    const preferredPath = preferredFolder ? path.join(preferredFolder, safe) : safe;
    const r = await dialog.showSaveDialog({ defaultPath: preferredPath, buttonLabel: 'Salvar arquivo', title: 'Receber arquivo no TransferLab' });
    await appendLog({ level: 'info', event: 'incoming-save-dialog-closed', details: { remoteDeviceId: String(remoteDeviceId || ''), canceled: !!r.canceled } });
    if (r.canceled || !r.filePath) return null;
    chosen = r.filePath;
    if (fs.existsSync(chosen)) {
      const ext = path.extname(chosen), base = path.basename(chosen, ext), dir = path.dirname(chosen);
      let i = 1; while (fs.existsSync(chosen)) chosen = path.join(dir, base + ' (' + i++ + ')' + ext);
    }
  }
  const tempPath = chosen + '.transferlab-' + crypto.randomUUID() + '.part';
  await fs.promises.writeFile(tempPath, Buffer.alloc(0), { flag: 'wx' });
  return { id: crypto.randomUUID(), path: tempPath, finalPath: chosen };
});
ipcMain.handle('save-chunk', async (_e, filePath, buffer, position) => {
  const fd = await fs.promises.open(filePath, 'r+');
  try { const data = Buffer.from(buffer); let written = 0; while (written < data.length) { const result = await fd.write(data, written, data.length - written, position + written); if (!result.bytesWritten) throw new Error('A gravação do bloco foi interrompida.'); written += result.bytesWritten; } }
  finally { await fd.close(); }
  return true;
});
ipcMain.handle('save-finish', async (_e, filePath, finalPath, expectedSize, expectedHash) => {
  const stat = await fs.promises.stat(filePath);
  if (stat.size !== expectedSize) return { ok: false, size: stat.size, reason: 'size-mismatch' };
  if (expectedHash) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => { const stream = fs.createReadStream(filePath); stream.on('data', chunk => hash.update(chunk)); stream.on('error', reject); stream.on('end', resolve); });
    const actualHash = hash.digest('hex');
    if (actualHash !== expectedHash) return { ok: false, size: stat.size, reason: 'sha256-mismatch' };
  }
  let destination = finalPath;
  if (fs.existsSync(destination)) { const ext = path.extname(finalPath), base = path.basename(finalPath, ext), dir = path.dirname(finalPath); let i = 1; while (fs.existsSync(destination)) destination = path.join(dir, base + ' (' + i++ + ')' + ext); }
  await fs.promises.rename(filePath, destination);
  return { ok: true, size: stat.size, path: destination };
});
ipcMain.handle('save-abort', async (_e, filePath) => { if (typeof filePath !== 'string' || !filePath.includes('.transferlab-') || !filePath.endsWith('.part')) return false; try { await fs.promises.rm(filePath, { force: true }); return true; } catch { return false; } });
ipcMain.handle('open-path', async (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('diagnostic-self-test', async () => {
  const result = { tempWriteReadDelete: false, logWritable: false, userDataWritable: false };
  const testPath = path.join(app.getPath('temp'), 'transferlab-test-' + crypto.randomUUID() + '.tmp');
  try { const payload = crypto.randomBytes(128); await fs.promises.writeFile(testPath, payload); result.tempWriteReadDelete = payload.equals(await fs.promises.readFile(testPath)); }
  catch (e) { result.tempError = e.message; } finally { try { await fs.promises.unlink(testPath); } catch {} }
  try { await fs.promises.mkdir(app.getPath('userData'), { recursive: true }); await fs.promises.access(app.getPath('userData'), fs.constants.W_OK); result.userDataWritable = true; } catch (e) { result.userDataError = e.message; }
  try { await appendLog({ level: 'info', event: 'diagnostic-self-test' }); result.logWritable = true; } catch (e) { result.logError = e.message; }
  return { ...result, appVersion: app.getVersion(), platform: process.platform, arch: process.arch, freeMemory: os.freemem(), totalMemory: os.totalmem(), background: { trayActive: !!tray, folderWatcherActive: deviceFolderWatchers.size > 0, folderRescanActive: [...deviceFolderWatchers.values()].some(entry => !!entry.poll), autoStartEnabled: !!app.getLoginItemSettings().openAtLogin } };
});
ipcMain.handle('diagnostic-read-logs', async () => { try { const files = [logFile() + '.1', logFile()]; const all = []; for (const file of files) { try { all.push(...(await fs.promises.readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { raw: line }; } })); } catch (error) { if (error.code !== 'ENOENT') throw error; } } return all.slice(-3000); } catch { return []; } });
ipcMain.handle('diagnostic-log', async (_e, entry) => { try { await appendLog({ level: entry.level || 'info', event: String(entry.event || 'client-log').slice(0, 120), details: entry.details || null }); return true; } catch { return false; } });
ipcMain.handle('export-diagnostic-report', async (_e, report) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = await dialog.showSaveDialog(win, { defaultPath: 'TransferLab-diagnostico-' + stamp + '.json', filters: [{ name: 'Relatório JSON', extensions: ['json'] }] });
  if (target.canceled || !target.filePath) return { canceled: true };
  const logs = await readLogs();
  const rotated = await fs.promises.readFile(logFile() + '.1', 'utf8').catch(() => '');
  const payload = report?.type === 'advanced-event-log' ? report : { ...report, logs: [...rotated.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return { raw: line }; } }), ...logs] };
  await fs.promises.writeFile(target.filePath, JSON.stringify(payload, null, 2), 'utf8');
  return { canceled: false, path: target.filePath };
});
