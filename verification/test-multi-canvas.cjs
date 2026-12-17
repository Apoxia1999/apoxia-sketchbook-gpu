const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const {spawn} = require('node:child_process');
const {once} = require('node:events');

const project = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const quitTimeout = ms => new Promise((_,reject) => { const timer=setTimeout(()=>reject(new Error('Quit timed out')),ms); timer.unref(); });
async function waitFor(check, description) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { const result = await check(); if (result) return result; } catch {}
    await delay(200);
  }
  throw new Error(`Timed out: ${description}`);
}
async function evaluate(target, expression) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve,reject) => { socket.addEventListener('open',resolve,{once:true}); socket.addEventListener('error',reject,{once:true}); });
    const result = new Promise((resolve,reject) => {
      socket.addEventListener('message', event => {
        const response = JSON.parse(event.data);
        if (response.id !== 1) return;
        if (response.error || response.result.exceptionDetails) reject(new Error(JSON.stringify(response.error || response.result.exceptionDetails)));
        else resolve(response.result.result.value);
      });
      socket.addEventListener('close', () => reject(new Error('DevTools connection closed')), {once:true});
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
    return await result;
  } finally { socket.close(); }
}
async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'apoxia-multi-canvas-'));
  const profile = path.join(temp,'profile');
  const data = path.join(temp,'data');
  await fs.mkdir(profile);
  await fs.writeFile(path.join(profile,'preferences.json'), JSON.stringify({'apoxia-language':'en'}));
  const listener = net.createServer(); listener.listen(0,'127.0.0.1'); await once(listener,'listening');
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve));
  const electron = process.env.ELECTRON_BIN || path.join(project,'node_modules/electron/dist/electron');
  const child = spawn(electron, [`--remote-debugging-port=${port}`,project], {env:{...process.env,APOXIA_GPU_PROFILE:profile,APOXIA_GPU_DATA_DIR:data,APOXIA_KEEP_SERVER:'0'},stdio:['ignore','pipe','pipe']});
  let diagnostics = '';
  for (const stream of [child.stdout,child.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-6000); });
  const exit = once(child,'exit');
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter(target => target.type==='page' && target.url.startsWith('http://127.0.0.1:'));
  const ready = async target => evaluate(target, 'Boolean(window.__sketchGPU && window.apoxiaDesktop)');
  const catalog = async target => evaluate(target, "window.apoxiaDesktop.canvases('list')");
  const addNote = async (target,text) => evaluate(target, `(async()=>{const item=await (await fetch('/api/text',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({x:10,y:20,displayWidth:200,displayHeight:100,textFontSize:18})})).json();await fetch('/api/items/'+item.id,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:${JSON.stringify(text)}})});return item.id;})()`);
  const readNotes = target => evaluate(target, "fetch('/api/items').then(r=>r.json()).then(items=>items.map(i=>i.text))");
  try {
    const first = await waitFor(async () => { const [page] = await targets(); return page && await ready(page) && page; }, 'first canvas');
    const principal = await catalog(first);
    assert.equal(principal.canvases.length,1);
    assert.equal(await evaluate(first,"window.apoxiaDesktop.restorePreferences().then(p=>p['apoxia-language'])"),'en');
    await addNote(first,'Principal only');
    await evaluate(first,"window.apoxiaDesktop.canvases('create','Eagle')");
    const second = await waitFor(async () => { const page=(await targets()).find(target=>target.id!==first.id); return page && await ready(page) && page; },'second canvas');
    const eagle = await catalog(second);
    assert.notEqual(principal.current,eagle.current);
    assert.notEqual(new URL(first.url).origin,new URL(second.url).origin);
    assert.deepEqual(await readNotes(first),['Principal only']);
    assert.deepEqual(await readNotes(second),[]);
    await addNote(second,'Eagle only');
    assert.deepEqual(await readNotes(first),['Principal only']);
    assert.deepEqual(await readNotes(second),['Eagle only']);
    await evaluate(second,"window.apoxiaDesktop.savePreferences({'apoxia-language':'es','apoxia.test':'eagle'})");
    assert.equal(await evaluate(first,"window.apoxiaDesktop.restorePreferences().then(p=>p['apoxia-language'])"),'en');
    assert.equal((await catalog(first)).canvases.length,2);
    await waitFor(()=>evaluate(first,"document.querySelector('#canvasChoice').options.length===2"),'updated selector');
    await evaluate(first,`(()=>{const choice=document.querySelector('#canvasChoice');choice.value=${JSON.stringify(eagle.current)};choice.dispatchEvent(new Event('change'));return true;})()`);
    await waitFor(()=>evaluate(first,`!document.querySelector('#canvasChoice').disabled && document.querySelector('#canvasChoice').value===${JSON.stringify(principal.current)}`),'selector returns to its own canvas');
    await Promise.all([evaluate(first,`window.apoxiaDesktop.canvases('switch',${JSON.stringify(eagle.current)})`),evaluate(second,`window.apoxiaDesktop.canvases('switch',${JSON.stringify(principal.current)})`)]);
    assert.equal((await targets()).length,2);
    assert.equal((await catalog(first)).current,principal.current);
    assert.equal((await catalog(second)).current,eagle.current);
    // Closing just Eagle should preserve Principal, and reopening it should use its saved data.
    await evaluate(second,"setTimeout(()=>window.close(),0); true");
    await waitFor(async () => (await targets()).length===1,'closed Eagle window');
    assert.deepEqual(await readNotes(first),['Principal only']);
    await evaluate(first,`window.apoxiaDesktop.canvases('switch',${JSON.stringify(eagle.current)})`);
    const reopened = await waitFor(async () => { const page=(await targets()).find(target=>target.id!==first.id); return page && await ready(page) && page; },'reopened Eagle');
    assert.deepEqual(await readNotes(reopened),['Eagle only']);
    assert.equal(await evaluate(reopened,"window.apoxiaDesktop.restorePreferences().then(p=>p['apoxia.test'])"),'eagle');
    await evaluate(first,"setTimeout(()=>window.close(),0); true");
    await waitFor(async()=>{ const runtime=JSON.parse(await fs.readFile(path.join(profile,'desktop-runtime.json'),'utf8')); return runtime.port===Number(new URL(reopened.url).port); },'primary backend promotion');
    assert.deepEqual(await readNotes(reopened),['Eagle only']);
    child.kill('SIGTERM');
    await Promise.race([exit,quitTimeout(30000)]);
    const config=JSON.parse(await fs.readFile(path.join(profile,'desktop.json'),'utf8'));
    assert.equal(config.canvases.length,2);
    for (const entry of config.canvases) await assert.rejects(fs.access(path.join(entry.directory,'.server.lock')));
    await assert.rejects(fs.access(path.join(profile,'desktop-runtime.json')));
    console.log('Multiple canvas windows, isolated contents and preferences, reuse, close/reopen and clean shutdown verified.');
  } catch (error) { console.error(diagnostics); console.error('Targets:',await targets().catch(()=>[])); console.error('Config:',await fs.readFile(path.join(profile,'desktop.json'),'utf8').catch(()=>'')); for(const target of await targets().catch(()=>[])) console.error('State:',await evaluate(target,`({url:location.href,ready:typeof window.__sketchGPU,desktop:typeof window.apoxiaDesktop,toast:document.querySelector('#toast')?.textContent})`).catch(e=>e.message)); throw error; }
  finally {
    if (child.exitCode===null && child.signalCode===null) { child.kill('SIGTERM'); await Promise.race([exit,delay(3000)]); }
    await fs.rm(temp,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
