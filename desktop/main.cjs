require('./node2shell-guard.cjs');
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, utilityProcess, clipboard, ClipboardItem } = require('electron');
const fs = require('node:fs/promises');
const archive = require('./archive.cjs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

app.setName('Apoxia SketchBook GPU');
const root = path.resolve(__dirname, '..');
const sessions = new Map();
const imageClipboardFormat = 'electron application/osclipboard;format="application/x-apoxia-canvas-images"';
let canvasImageClipboard, clipboardRevision = 0, clipboardQueue = Promise.resolve();
const pendingWrites = new Map();
let primarySession, activeSession, quitting = false, quitPromise;
let config = {}, links = {};
const english = require('../locales/en.json');
function t(message, session = activeSession) {return session?.entry.preferences?.['apoxia-language']==='en' ? english[message] || message : message;}
const profile=process.env.APOXIA_GPU_PROFILE?path.resolve(process.env.APOXIA_GPU_PROFILE):app.getPath('userData');
app.setPath('userData',profile);
const localMediaKey=randomBytes(32).toString('hex');
const configPath = path.join(profile, 'desktop.json');
const prefsPath = path.join(profile, 'preferences.json');
const linksPath = path.join(profile, 'native-links.json');
const runtimePath=path.join(profile,'desktop-runtime.json');
const defaultCanvasDir=path.join(profile,'canvas');
async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
function queueFileChange(file, change) {
  const previous = pendingWrites.get(file) || Promise.resolve();
  const operation = previous.catch(() => {}).then(change);
  pendingWrites.set(file, operation);
  operation.finally(() => { if (pendingWrites.get(file) === operation) pendingWrites.delete(file); }).catch(() => {});
  return operation;
}
function writeJson(file, value) {
  const contents = JSON.stringify(value);
  return queueFileChange(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, contents, { mode: 0o600 });
      await fs.rename(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
  });
}
function trusted(event) {
  const session = [...sessions.values()].find(value => value.window && !value.window.isDestroyed() && value.window.webContents === event.sender);
  if (!session || !event.senderFrame || new URL(event.senderFrame.url).origin !== session.origin) throw new Error(t('Solicitud de escritorio no autorizada'));
  return session;
}
function focusedSession() {
  return [...sessions.values()].find(session => session.window === BrowserWindow.getFocusedWindow()) || activeSession;
}
function saveConfig() { return writeJson(configPath, config); }
function linksFor(session) { return { ...links, ...session.entry.links }; }
function savePreferences(session) {
  const writes = [saveConfig()];
  if (session === primarySession) writes.push(writeJson(prefsPath, session.entry.preferences));
  return Promise.all(writes);
}
// The legacy runtime file is the LAN relay's target. Keep it on the primary
// canvas until that canvas closes, even when another desktop window takes focus.
async function publishPrimary(session) {
  primarySession = session;
  if (!session) {
    await queueFileChange(runtimePath, () => fs.rm(runtimePath, { force: true }));
    return;
  }
  config.canvasDir = session.entry.directory;
  config.port = session.port;
  await Promise.all([
    saveConfig(),
    writeJson(prefsPath, session.entry.preferences),
    writeJson(runtimePath, { port: session.port, token: session.token, pid: session.backend.pid, canvasDir: session.entry.directory }),
  ]);
}
function external(url) {
  try { const parsed = new URL(url); if (['https:', 'http:'].includes(parsed.protocol)) shell.openExternal(parsed.href).catch(() => {}); } catch {}
}
async function openLocalFile(file) {
  if(process.platform==='linux') {
    // GIO uses the file's MIME association, as Nautilus does. Avoid xdg-open's
    // generic browser fallback, which can download local files instead of opening them.
    try {
      await new Promise((resolve,reject)=> {
        const child=spawn('gio',['open',file],{stdio:['ignore','ignore','pipe']});
        let details='';
        child.stderr.on('data',chunk=> {details=(details+chunk).slice(-2000);});
        child.once('error',reject);
        child.once('close',code=>code===0?resolve():reject(new Error(details.trim() || 'Could not open this file with its default application.')));
      });
      return;
    } catch(error) {if(error.code!=='ENOENT') throw error;}
  }
  const error=await shell.openPath(file);
  if(error) throw new Error(error);
}
function startBackend(session, port) {
  const tools = app.isPackaged ? path.join(process.resourcesPath, 'tools') : path.join(root, '.desktop-tools', `${process.platform}-${process.arch}`);
  return new Promise((resolve, reject) => {
    session.token = randomBytes(32).toString('hex');
    const child = utilityProcess.fork(path.join(__dirname, 'backend.cjs'), [], {
      cwd: app.isPackaged ? profile : root, serviceName: `Apoxia SketchBook · ${session.entry.name}`, stdio: 'pipe',
      env: { ...process.env, PORT: String(port), REFERENCIAS_DATA_DIR: session.entry.directory, APOXIA_DESKTOP_TOKEN: session.token, APOXIA_LOCAL_MEDIA_KEY: localMediaKey,
        APOXIA_FFMPEG: path.join(tools, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
        APOXIA_FFPROBE: path.join(tools, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe') },
    });
    session.backend = child;
    let ready = false, details = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(t('El motor del canvas no pudo arrancar a tiempo.', session))); }, 60000);
    child.stderr?.on('data', chunk => { details = (details + chunk).slice(-5000); });
    child.on('message', message => {
      if (message.type === 'ready') {
        ready = true; clearTimeout(timer);
        session.port = message.port;
        session.origin = `http://127.0.0.1:${message.port}`;
        resolve();
      }
      if (message.type === 'startup-error') { clearTimeout(timer); reject(Object.assign(new Error(message.message), { code: message.code })); }
    });
    child.on('exit', code => {
      clearTimeout(timer);
      if (session.backend === child) session.backend = null;
      if (!ready) reject(new Error(details || `No se pudo iniciar el canvas (${code}).`));
      else if (!session.closing && !quitting) {
        dialog.showErrorBox('Apoxia SketchBook', `${session.entry.name}: ${t('El motor del canvas se ha detenido', session)}.\n${details}`);
        discardSession(session).catch(console.error);
      }
    });
  });
}
async function stopBackend(session) {
  if (!session.backend?.pid) return;
  await new Promise((resolve, reject) => {
    const child = session.backend;
    const cleanup = () => { child.removeListener('message', message); child.removeListener('exit', exit); };
    const message = value => { if (value.type === 'shutdown-error') { cleanup(); reject(new Error(value.message)); } };
    const exit = () => { cleanup(); resolve(); };
    child.on('message', message); child.once('exit', exit); child.postMessage({ type: 'shutdown' });
  });
}
function registerCanvas(directory, name = 'Principal', preferences = {}) {
  config.canvases ||= [];
  let entry = config.canvases.find(value => value.directory === directory);
  if (!entry) {
    entry = { id: randomUUID(), name, directory, preferences };
    config.canvases.push(entry);
  }
  entry.preferences ||= {};
  return entry;
}
function canvasCatalog(session) {
  return { current: session.entry.id, canvases: config.canvases.map(({id,name}) => ({id,name})) };
}
function notifyCatalog() {
  for (const session of sessions.values()) {
    if (session.window && !session.window.isDestroyed()) session.window.webContents.send('desktop:canvas-catalog', canvasCatalog(session));
  }
}
function activateSession(session) {
  if (session.closing) return;
  activeSession = session;
  if (config.lastCanvasId !== session.entry.id) {
    config.lastCanvasId = session.entry.id;
    saveConfig().catch(console.error);
  }
  installMenu();
}
function showSession(session) {
  if (!session.window || session.window.isDestroyed() || session.closing) return;
  if (session.window.isMinimized()) session.window.restore();
  session.window.show();
  session.window.focus();
  activateSession(session);
}
async function discardSession(session) {
  session.closing = true;
  sessions.delete(session.entry.id);
  if (session.window && !session.window.isDestroyed()) session.window.destroy();
  if (activeSession === session) activeSession = [...sessions.values()].find(value => !value.closing && value.window);
  if (primarySession === session) {
    const next = [...sessions.values()].find(value => !value.closing && value.backend?.pid && value.port);
    await publishPrimary(next);
  }
  if (activeSession && !quitPromise) activateSession(activeSession);
  if (!sessions.size && !quitPromise && !quitting) app.quit();
}
function closeSession(session) {
  if (session.closePromise) return session.closePromise;
  session.closing = true;
  session.closePromise = (async () => {
    try {
      await session.ready;
      if (session.transferPromise) await session.transferPromise.catch(() => {});
      if (session.window && !session.window.isDestroyed()) {
        const [width,height] = session.window.getSize();
        session.entry.geometry = { width, height };
        await session.window.webContents.executeJavaScript('window.apoxiaPrepareQuit?.()', true);
        await saveConfig();
      }
      await stopBackend(session);
      await discardSession(session);
    } catch (error) {
      session.closing = false;
      session.closePromise = null;
      if (session.window && !session.window.isDestroyed()) session.window.webContents.executeJavaScript('document.body.style.pointerEvents=""').catch(() => {});
      throw error;
    }
  })();
  return session.closePromise;
}
function closeApp() {
  if (quitPromise) return quitPromise;
  quitPromise = (async () => {
    try {
      // Record the focused canvas for the next launch before closing any windows.
      await saveConfig();
      const results = await Promise.allSettled([...sessions.values()].map(closeSession));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      quitting = true; app.quit();
    } catch (error) {
      quitPromise = null;
      const remaining = [...sessions.values()].find(session => !session.closing && session.window);
      if (!primarySession && remaining) await publishPrimary(remaining).catch(console.error);
      if (remaining) activateSession(remaining);
      dialog.showErrorBox(t('No se pudo terminar el guardado'), error.message);
    }
  })();
  return quitPromise;
}
// systemd stops the main process first, leaving each backend alive long enough to save.
for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => { if (!quitting) closeApp(); });
function openCanvas(entry) {
  if (quitPromise || quitting) return Promise.reject(new Error(t('Espera a que termine el guardado')));
  const existing = sessions.get(entry.id);
  if (existing) {
    if (existing.closing) return (existing.closePromise || existing.ready).then(() => openCanvas(entry));
    if (existing.window?.isDestroyed()) return closeSession(existing).then(() => openCanvas(entry));
    return existing.ready.then(() => { showSession(existing); return existing; });
  }
  const session = { entry, closing: false };
  sessions.set(entry.id, session);
  session.ready = (async () => {
    try {
      const port = primarySession ? 0 : config.port || 0;
      await startBackend(session, port).catch(error => { if (error.code === 'EADDRINUSE') return startBackend(session, 0); throw error; });
      const geometry = entry.geometry || {};
      const window = session.window = new BrowserWindow({
        title: `Apoxia SketchBook · ${entry.name}`,
        width: geometry.width || config.width || 1440, height: geometry.height || config.height || 960,
        minWidth: 700, minHeight: 500, icon: path.join(root, 'build/icon.png'), backgroundColor: '#132124', show: false, autoHideMenuBar: true,
        webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: false, partition: `canvas-${randomUUID()}` },
      });
      const browserSession = window.webContents.session;
      browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        if (new URL(details.url).origin === session.origin) headers['X-Apoxia-Desktop-Token'] = session.token;
        callback({ requestHeaders: headers });
      });
      browserSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
      window.webContents.setWindowOpenHandler(({url}) => { external(url); return { action: 'deny' }; });
      window.webContents.on('will-navigate', (event, url) => { if (url !== `${session.origin}/`) { event.preventDefault(); external(url); } });
      window.on('focus', () => activateSession(session));
      window.on('close', event => {
        if (quitting) return;
        event.preventDefault();
        const [width,height] = window.getSize();
        entry.geometry = { width, height };
        saveConfig().catch(console.error);
        if (!quitPromise && process.env.APOXIA_KEEP_SERVER === '1' && sessions.size === 1) window.hide();
        else closeSession(session).catch(error => dialog.showErrorBox(t('No se pudo terminar el guardado', session), error.message));
      });
      window.on('closed', () => {
        // Renderer-initiated closure can bypass the native close event.
        if (!session.closing && sessions.get(entry.id) === session) closeSession(session).catch(error => dialog.showErrorBox(t('No se pudo terminar el guardado', session), error.message));
      });
      window.once('ready-to-show', () => { if (!session.closing) showSession(session); });
      // Retain the canvas name in the desktop task switcher.
      window.on('page-title-updated', event => event.preventDefault());
      if (!primarySession) await publishPrimary(session);
      await window.loadURL(`${session.origin}/`);
      window.setTitle(`Apoxia SketchBook · ${entry.name}`);
      notifyCatalog();
      return session;
    } catch (error) {
      session.closing = true;
      await stopBackend(session).catch(() => session.backend?.kill());
      await discardSession(session);
      throw error;
    }
  })();
  return session.ready;
}
async function changeCanvas(session, id, name) {
  if (session.closing || quitPromise) throw new Error(t('Espera a que termine el guardado', session));
  let entry = config.canvases.find(value => value.id === id);
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) throw new Error(t('Escribe un nombre de hasta 80 caracteres', session));
    const directory = path.join(profile, 'canvases', randomUUID());
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    entry = registerCanvas(directory, name.trim());
    await saveConfig();
    notifyCatalog();
  }
  if (!entry) throw new Error(t('Canvas no disponible', session));
  await openCanvas(entry);
  return canvasCatalog(session);
}
ipcMain.handle('desktop:canvases', async (event, action, value) => {
  const session = trusted(event);
  if (action === 'list') return canvasCatalog(session);
  if (!['create','switch'].includes(action)) throw new Error('Acción de canvas inválida');
  if (session.transferPromise) throw new Error(t('Ya hay una operación de archivos en curso', session));
  return changeCanvas(session, action === 'switch' ? value : null, action === 'create' ? value : undefined);
});
async function copyCanvas(source, requireVaults = true) {
  const state = await readJson(path.join(source, 'state.json'), null);
  if (!state || !Array.isArray(state.items) || (requireVaults && !Array.isArray(state.vaults))) throw new Error(t('Selecciona la carpeta data que contiene state.json.'));
  try { await fs.access(path.join(source, '.server.lock')); throw new Error(t('Cierra el servidor o la app que utiliza ese canvas antes de copiarlo.')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const destination = path.join(profile, 'canvases', `importado-${randomUUID()}`);
  await fs.cp(source, destination, { recursive: true, dereference: false, filter: value => !['.server.lock', 'tmp'].includes(path.basename(value)) });
  return destination;
}
async function importCanvas(session) {
  if (session.closing || session.transferPromise || quitPromise) throw new Error(t('Ya hay una operación de archivos en curso', session));
  session.transferPromise = (async () => {
    const {canceled,filePaths} = await dialog.showOpenDialog(session.window, { title: t('Importar una copia de la carpeta data de otro canvas', session), properties: ['openDirectory'] });
    if (canceled) return;
    const entry = registerCanvas(await copyCanvas(filePaths[0]), path.basename(filePaths[0]));
    await saveConfig(); notifyCatalog();
    await openCanvas(entry);
  })();
  try { await session.transferPromise; } finally { session.transferPromise = null; }
}
function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: t('Archivo'), submenu: [
      { label: t('Carpeta del canvas'), click: () => { const session = focusedSession(); if (session) shell.openPath(session.entry.directory); } },
      { label: t('Importar copia de un canvas…'), click: () => { const session = focusedSession(); if (session) importCanvas(session).catch(error => dialog.showErrorBox(t('Importar canvas', session), error.message)); } },
      { type: 'separator' }, { label: t('Salir'), accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
    ] },
    { label: t('Editar'), submenu: [{ role: 'undo',label:t('Deshacer') }, { role: 'redo',label:t('Rehacer') }, { type: 'separator' }, { role: 'cut',label:t('Cortar') }, { role: 'copy',label:t('Copiar') }, { id:'paste-canvas',label:t('Pegar'),accelerator:'CmdOrCtrl+V',click:()=>focusedSession()?.window?.webContents.send('desktop:paste-command') }, { role: 'selectAll',label:t('Seleccionar todo') }] },
    { label: t('Ver'), submenu: [{ role: 'togglefullscreen',label:t('Pantalla completa') }, { role: 'reload',label:t('Recargar') }, ...(!app.isPackaged ? [{ role: 'toggleDevTools',label:t('Herramientas de desarrollo') }] : [])] },
    { label: t('Ayuda'), submenu: [{ label: t('Acerca de Apoxia SketchBook'), click: () => { const session = focusedSession(); if (session) dialog.showMessageBox(session.window, { title: 'Apoxia SketchBook', message: `Apoxia SketchBook ${app.getVersion()}`, detail: t('Canvas local · Magic Laser · Vaults cifradas\nTus datos se guardan en este ordenador.') }); } }] },
  ]));
}
function backendCall(session, type) {
  const child=session.backend,requestId=randomUUID();
  return new Promise((resolve,reject)=> {
    const cleanup=()=>{child.removeListener('message',reply);child.removeListener('exit',exit);};
    const reply=value=>{if(value.type!=='backup-reply' || value.requestId!==requestId)return;cleanup();value.error?reject(new Error(t(value.error))):resolve(value.value);};
    const exit=()=>{cleanup();reject(new Error(t('El motor del canvas se ha detenido.')));};
    child.on('message',reply);child.once('exit',exit);child.postMessage({type,requestId});
  });
}
async function transferCanvas(session, action) {
  const {window, entry} = session;
  const canvasDir = entry.directory;
  let last=0,phase='';
  const progress=value=>{const now=Date.now();if(value.phase!==phase || now-last>100 || value.completed===value.total){phase=value.phase;last=now;if(!window.isDestroyed())window.webContents.send('desktop:transfer-progress',value);}};
  if(action==='import') {
    const choice=await dialog.showOpenDialog(window,{title:t('Importar canvas ZIP'),properties:['openFile'],filters:[{name:'ZIP',extensions:['zip']}]});
    if(choice.canceled)return {cancelled:true};
    const directory=path.join(profile,'canvases',`zip-${randomUUID()}`);
    await fs.mkdir(directory,{recursive:true});
    let imported;
    try {progress({phase:'import',completed:0,total:0});imported=await archive.extractZip(choice.filePaths[0],directory,progress);}
    catch(error){await fs.rm(directory,{recursive:true,force:true});throw error;}
    const preferences = Object.fromEntries(Object.entries(imported.preferences).filter(([key,value]) => /^(apoxia|referencias\.)/.test(key) && typeof value === 'string'));
    const newEntry = registerCanvas(imported.data, path.basename(choice.filePaths[0], '.zip'), preferences);
    newEntry.links = imported.registry;
    await saveConfig();
    notifyCatalog();
    await openCanvas(newEntry);
    return {action};
  }
  let includeLinks=action==='copy',destination;
  if(action==='export') {
    const choice=await dialog.showMessageBox(window,{type:'question',title:t('Exportar canvas ZIP'),message:t('¿Incluir los archivos vinculados?'),detail:t('Las imágenes, vídeos y vaults del canvas se incluyen siempre. Los archivos vinculados se copiarán primero a DATA.'),buttons:[t('Solo canvas'),t('Canvas y archivos vinculados'),t('Cancelar')],cancelId:2,defaultId:1});
    if(choice.response===2)return {cancelled:true};includeLinks=choice.response===1;
    const save=await dialog.showSaveDialog(window,{title:t('Exportar canvas ZIP'),defaultPath:path.join(app.getPath('documents'),`ApoxiaSketchBook-${new Date().toISOString().slice(0,10)}.zip`),filters:[{name:'ZIP',extensions:['zip']}]});
    if(save.canceled)return {cancelled:true};destination=save.filePath;
  }
  let leased=false;
  try {
    const inventory=await backendCall(session, 'backup-begin');leased=true;
    const registry = linksFor(session);
    if(inventory.unknown.length && Object.keys(registry).length)throw new Error(t('Abre las vaults antiguas una vez antes de copiar sus archivos vinculados.'));
    let copied={count:0,files:{}};
    if(action==='copy-media'){progress({phase:'copy',completed:0,total:0});copied.count=await archive.copyMediaFiles(canvasDir,progress);}
    if(includeLinks){progress({phase:'copy',completed:0,total:0});copied=await archive.copyLinkedFiles(canvasDir,inventory.ids,registry,progress); entry.links ||= {}; for (const id of inventory.ids) if (copied.files[id]) entry.links[id] = copied.registry[id]; await saveConfig();}
    if(action==='export') {
      const entries={};for(const id of inventory.ids) {if(includeLinks && copied.files[id])entries[id]=copied.files[id];else if(registry[id])entries[id]={external:registry[id]};}
      progress({phase:'export',completed:0,total:0});
      await archive.exportZip(canvasDir,destination,{format:'apoxia-sketchbook',version:1,appVersion:app.getVersion(),includeLinks,links:entries},entry.preferences,progress);
    }
    return {action,count:copied.count};
  } finally {if(leased)await backendCall(session, 'backup-end');}
}
ipcMain.handle('desktop:transfer',async (event,action)=> {
  const session = trusted(event);
  if(!['copy','copy-media','export','import'].includes(action))throw new Error('Invalid action');
  if(session.closing || session.transferPromise || quitPromise)throw new Error(t('Ya hay una operación de archivos en curso', session));
  session.transferPromise=transferCanvas(session,action);
  try{return await session.transferPromise;}catch(error){throw new Error(t(error.message, session));}finally{session.transferPromise=null;}
});
ipcMain.handle('desktop:choose-file', async event => {
  const session = trusted(event);
  const result = await dialog.showOpenDialog(session.window, { title: t('Enlazar la selección con un archivo'), properties: ['openFile'] });
  if (result.canceled) return null;
  const file = path.resolve(result.filePaths[0]);
  if (!(await fs.stat(file)).isFile()) throw new Error(t('Selecciona un archivo.'));
  const id = randomUUID(); links[id] = file; await writeJson(linksPath, links);
  return { id, name: path.basename(file) };
});
ipcMain.handle('desktop:import-linked-media',async(event,file,query,headers)=>{
  const {origin,token} = trusted(event);
  if(typeof file!=='string'||!path.isAbsolute(file)||!(await fs.stat(file)).isFile())throw new Error(t('Selecciona un archivo.'));
  if(typeof query!=='string'||query.length>10000)throw new Error('Importación inválida');
  const params=new URLSearchParams(query);params.set('linked','1');
  const response=await fetch(`${origin}/api/items?${params}`,{method:'POST',headers:{'Content-Type':'application/json','X-Apoxia-Desktop-Token':token,'X-Apoxia-Local-Media-Key':localMediaKey,...(typeof headers?.['X-Apoxia-Thumbnail']==='string'?{'X-Apoxia-Thumbnail':headers['X-Apoxia-Thumbnail']}:{})},body:JSON.stringify({path:file})});
  const item=await response.json();if(!response.ok)throw new Error(item.error||'No se pudo importar');return item;
});
ipcMain.handle('desktop:register-picked-file', async (event, file) => {
  trusted(event);
  if(typeof file!=='string' || !path.isAbsolute(file) || !(await fs.stat(file)).isFile()) throw new Error(t('Selecciona un archivo.'));
  const id=randomUUID();links[id]=file;await writeJson(linksPath,links);
  return {id,name:path.basename(file)};
});
ipcMain.handle('desktop:open-file', async (event, id) => {
  const registry = linksFor(trusted(event));
  if (typeof id !== 'string' || !registry[id]) throw new Error(t('Este archivo no está enlazado en este ordenador.'));
  const file = registry[id], stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) throw new Error(t('El archivo se ha movido o ya no existe. Vuelve a enlazarlo.'));
  let nativeExecutable = /\.AppImage$/i.test(file);
  if(process.platform==='linux' && stat.mode & 0o111) {
    const handle=await fs.open(file,'r');
    try {const header=Buffer.alloc(4);await handle.read(header,0,4,0);nativeExecutable ||= header.equals(Buffer.from([0x7f,0x45,0x4c,0x46]));}
    finally {await handle.close();}
  }
  if (process.platform === 'linux' && nativeExecutable) {
    if (!(stat.mode & 0o111)) throw new Error(t('Esta aplicación no tiene permiso de ejecución.'));
    await new Promise((resolve, reject) => { const child = spawn(file, [], { detached: true, stdio: 'ignore' }); child.once('error', reject); child.once('spawn', () => { child.unref(); resolve(); }); });
  } else await openLocalFile(file);
});
ipcMain.handle('desktop:open-original', async (event, id) => {
  const {origin,token,entry} = trusted(event);
  if(typeof id!=='string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error(t('Referencia inválida.'));
  // Ask the backend: it checks availability and protects encrypted Vault originals.
  const response=await fetch(`${origin}/api/items/${id}/original-path`,{headers:{'X-Apoxia-Desktop-Token':token}});
  const result=await response.json();
  if(!response.ok) throw new Error(result.error || t('Original no disponible.'));
  const managed=path.resolve(result.path);
  const originals=path.resolve(entry.directory,'originals');
  if(path.dirname(managed)!==originals || !path.basename(managed).startsWith(`${id}.`))throw new Error(t('Ruta del original inválida.'));
  const file=await fs.realpath(managed);
  if(!(await fs.stat(file)).isFile())
    throw new Error(t('Ruta del original inválida.'));
  await openLocalFile(file);
});
function queueClipboard(change) {
  const operation = clipboardQueue.catch(()=>{}).then(change);
  clipboardQueue = operation;
  return operation;
}
async function clipboardMarker() {
  try {
    const entries = await clipboard.read();
    const entry = entries.find(item => item.types.includes(imageClipboardFormat));
    if (!entry) return null;
    return await (await entry.getType(imageClipboardFormat)).text();
  } catch { return null; }
}
async function writeImageClipboard(record, png = null) {
  const contents = {[imageClipboardFormat]: new Blob([record.id])};
  if (png) contents['image/png'] = new Blob([png],{type:'image/png'});
  await clipboard.write([new ClipboardItem(contents)]);
}
async function clipboardBackend(session, endpoint, body) {
  if (!session.backend?.pid || session.closing) throw Error(t('Canvas no disponible', session));
  const response = await fetch(`${session.origin}/api/desktop/${endpoint}`, {
    method:'POST', headers:{'Content-Type':'application/json','X-Apoxia-Desktop-Token':session.token,'X-Apoxia-Local-Media-Key':localMediaKey}, body:JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(t(result.error || 'Copia inválida', session));
  return result;
}
ipcMain.handle('desktop:copy-canvas-images', (event, images) => {
  const session = trusted(event), revision = ++clipboardRevision;
  return queueClipboard(async () => {
    if (revision !== clipboardRevision) return null;
    try {
      const result = await clipboardBackend(session,'clipboard-images',{images});
      const record = {id:randomUUID(),source:session,images:result.images};
      if (revision !== clipboardRevision) return null;
      await writeImageClipboard(record);
      canvasImageClipboard = record;
      return record.id;
    } catch (error) {
      if (revision !== clipboardRevision) return null;
      const previous = canvasImageClipboard;
      canvasImageClipboard = null;
      if (previous && await clipboardMarker() === previous.id) clipboard.clear();
      throw error;
    }
  });
});
ipcMain.handle('desktop:preview-canvas-clipboard', (event, id, png) => {
  const session = trusted(event);
  return queueClipboard(async () => {
    const record = canvasImageClipboard;
    if (record?.source !== session || record.id !== id || await clipboardMarker() !== id) return false;
    if (!(png instanceof Uint8Array) || !png.length) return false;
    await writeImageClipboard(record,png);
    return true;
  });
});
ipcMain.handle('desktop:clear-canvas-clipboard', event => {
  trusted(event); ++clipboardRevision;
  return queueClipboard(async () => {
    const record = canvasImageClipboard;
    canvasImageClipboard = null;
    if (record && await clipboardMarker() === record.id) clipboard.clear();
  });
});
ipcMain.handle('desktop:paste-canvas-images', async (event, destination, hasLocalCopy) => {
  const session = trusted(event);
  await clipboardQueue.catch(()=>{});
  const record = canvasImageClipboard;
  if (!record || await clipboardMarker() !== record.id) return null;
  if (record.source === session && hasLocalCopy) return {local:true};
  const source = sessions.get(record.source.entry.id);
  // Recheck the source if its canvas is still open, in case the image has
  // since been moved into an encrypted Vault. Closed canvases retain public assets.
  if (source && !source.closing && source.backend?.pid) await clipboardBackend(source,'clipboard-images',{images:record.images});
  return clipboardBackend(session,'paste-images',{sourceDirectory:record.source.entry.directory,images:record.images,x:destination?.x,y:destination?.y});
});
ipcMain.handle('desktop:clipboard-image',async event=>{
  trusted(event);
  const entries=await clipboard.read();
  for(const entry of entries) {
    const type=entry.types.find(type=>type==='image/png')||entry.types.find(type=>type.startsWith('image/'));
    if(type){const blob=await entry.getType(type);return {type,bytes:new Uint8Array(await blob.arrayBuffer())};}
  }
  return null;
});
ipcMain.handle('desktop:paste-native', event => { trusted(event).window.webContents.paste(); });
ipcMain.handle('desktop:show-canvas-folder', async event => shell.openPath(trusted(event).entry.directory));
ipcMain.handle('desktop:restore-preferences', event => trusted(event).entry.preferences);
ipcMain.handle('desktop:set-language', async (event, language) => {
  const session = trusted(event);
  if (!['es','en'].includes(language)) throw new Error('Invalid language');
  session.entry.preferences['apoxia-language'] = language;
  await savePreferences(session);
  if (session === activeSession) installMenu();
});
ipcMain.handle('desktop:save-preferences', async (event, values) => {
  const session = trusted(event);
  if (!values || typeof values !== 'object' || JSON.stringify(values).length > 1000000) throw new Error(t('Preferencias inválidas.', session));
  session.entry.preferences = Object.fromEntries(Object.entries(values).filter(([key,value]) => /^(apoxia|referencias\.)/.test(key) && typeof value === 'string'));
  await savePreferences(session);
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { const session = focusedSession() || primarySession; if (session) showSession(session); });
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); closeApp(); } });
  // Windows may briefly all be closed while a canvas is opening or shutting down.
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    await fs.mkdir(profile, { recursive: true });
    config = await readJson(configPath, {}); links = await readJson(linksPath, {});
    const legacyDirectory = config.canvasDir || defaultCanvasDir;
    const legacyPreferences = await readJson(prefsPath, {});
    if (!config.lastCanvasId && config.canvases?.length) registerCanvas(legacyDirectory).preferences = legacyPreferences;
    let entry = config.canvases?.find(value => value.id === config.lastCanvasId);
    if (process.env.APOXIA_GPU_DATA_DIR) {
      const directory = path.resolve(process.env.APOXIA_GPU_DATA_DIR);
      entry = registerCanvas(directory, config.canvases?.length ? 'Importado' : 'Principal', directory === legacyDirectory || !config.lastCanvasId ? legacyPreferences : {});
    } else if (!entry) entry = registerCanvas(legacyDirectory, config.canvases?.length ? 'Importado' : 'Principal', legacyPreferences);
    if (process.env.APOXIA_IMPORT_CANVAS) entry = registerCanvas(await copyCanvas(path.resolve(process.env.APOXIA_IMPORT_CANVAS), false), 'Importado');
    config.lastCanvasId = entry.id;
    await saveConfig();
    await openCanvas(entry);
  }).catch(error => { dialog.showErrorBox(t('No se pudo abrir Apoxia SketchBook'), t(error.message)); quitting = true; app.quit(); });
}
