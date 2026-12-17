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
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true,userGesture:true}}));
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
  const readNotes = target => evaluate(target, "fetch('/api/items').then(r=>r.json()).then(items=>items.filter(i=>i.type==='text').map(i=>i.text))");
  const readImages = target => evaluate(target, "fetch('/api/items').then(r=>r.json()).then(items=>items.filter(i=>i.type==='image'))");
  const pasteImages = target => evaluate(target, "(async()=>{await initialBoardReady;pointerOnPage=true;pointerPosition={x:innerWidth/2,y:innerHeight/2};await pasteClipboardOnCanvas();return document.querySelector('#toast').textContent;})()");
  const copyImages = (target,ids) => evaluate(target,`(async()=>{await copyCanvasObjects(${JSON.stringify(ids)}.map(id=>({kind:'items',id})));return document.querySelector('#toast').textContent;})()`);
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
    const originals=await evaluate(first,`(async()=>{await initialBoardReady;const files=[];for(const [w,h,color] of [[48,24,'red'],[60,40,'blue']]){const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;const context=canvas.getContext('2d');context.fillStyle=color;context.fillRect(0,0,w,h);files.push(new File([await new Promise(r=>canvas.toBlob(r))],color+'.png',{type:'image/png'}));}await addFiles(files,300,300,{copyMedia:true});const images=[...items.values()].filter(i=>i.type==='image');const first=images[0];const cropped=await apiChange('/api/items/'+first.id,'PATCH',{crop:{x:.25,y:0,width:.5,height:1},displayWidth:180});items.set(first.id,cropped);updateCard(cropped);return [cropped,images[1]];})()`);
    assert.equal(originals.length,2);
    assert.match(await copyImages(first,[originals[0].id]),/copied|copiada/i);
    const png=await evaluate(second,"window.apoxiaDesktop.readClipboardImage().then(value=>value&&({type:value.type,width:new DataView(value.bytes.buffer,value.bytes.byteOffset,value.bytes.byteLength).getUint32(16),height:new DataView(value.bytes.buffer,value.bytes.byteOffset,value.bytes.byteLength).getUint32(20)}))");
    assert.deepEqual(png,{type:'image/png',width:24,height:24});
    await pasteImages(first);assert.equal((await readImages(first)).length,3);
    await evaluate(first,'travelHistory()');assert.equal((await readImages(first)).length,2);
    await pasteImages(second);assert.equal((await readImages(second)).length,1);
    assert.deepEqual((await readImages(second))[0].crop,originals[0].crop);
    await evaluate(second,'travelHistory()');assert.equal((await readImages(second)).length,0);
    assert.match(await copyImages(first,originals.map(i=>i.id)),/copied|copiadas/i);
    const pasteToast=await pasteImages(second);
    const pasted=await readImages(second);assert.equal(pasted.length,2,pasteToast);
    assert.deepEqual(pasted.map(i=>i.crop),originals.map(i=>i.crop||null));
    for(const [index,image] of pasted.entries()){
      assert.notEqual(image.id,originals[index].id);
      assert.equal(image.name,originals[index].name);
      assert.equal(image.displayWidth,originals[index].displayWidth);
      const digest=async(target,id)=>evaluate(target,`fetch('/original/${id}').then(r=>r.arrayBuffer()).then(b=>crypto.subtle.digest('SHA-256',b)).then(b=>Array.from(new Uint8Array(b)))`);
      assert.deepEqual(await digest(second,image.id),await digest(first,originals[index].id));
    }
    assert.equal(pasted[1].x-pasted[0].x,originals[1].x-originals[0].x);
    assert.equal(pasted[1].y-pasted[0].y,originals[1].y-originals[0].y);
    await evaluate(second,'travelHistory()');assert.equal((await readImages(second)).length,0);
    await evaluate(second,'travelHistory(true)');assert.equal((await readImages(second)).length,2);
    assert.equal((await readImages(first)).length,2);
    console.log('Cross-canvas grouped image clipboard, native PNG, originals, geometry and undo/redo verified.');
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
    await pasteImages(reopened);
    assert.equal((await readImages(reopened)).length,4);
    // Replacing the clipboard from outside SketchBook's object-copy path must win.
    await evaluate(reopened,`window.apoxiaDesktop.canvases('switch',${JSON.stringify(eagle.current)})`);
    await evaluate(reopened,`(async()=>{const canvas=document.createElement('canvas');canvas.width=82;canvas.height=41;const ctx=canvas.getContext('2d');ctx.fillStyle='green';ctx.fillRect(0,0,82,41);await navigator.clipboard.write([new ClipboardItem({'image/png':new Promise(r=>canvas.toBlob(r))})]);})()`);
    await pasteImages(reopened);
    const afterExternal=await readImages(reopened);assert.equal(afterExternal.length,5);assert.equal(afterExternal.at(-1).width,82);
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
