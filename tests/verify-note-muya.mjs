/* Real settings UI + isolated backend. Credentials are fictional; no external API calls. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { findBrowser } from './_browser.mjs';
const require=createRequire(import.meta.url);
const {selectSidecarPort,waitForOwnedSidecar}=require('../electron/sidecar-connection');
const root=mkdtempSync(path.join(os.tmpdir(),'lithub-muya-ui-'));
const data=path.join(root,'data');mkdirSync(data);
writeFileSync(path.join(data,'library.json'),JSON.stringify({papers:{p1:{id:'p1',title:'Notes fixture',added:'2026-11-08',authors:'Test author',cat:'local',pages:1},p2:{id:'p2',title:'Empty notes fixture',added:'2026-11-08',cat:'local'}},tasks:{},settings:{}}));
const port=await selectSidecarPort(),base=`http://127.0.0.1:${port}`,instance='profiles-ui-test';
const backend=spawn('python',['-B','-m','uvicorn','main:app','--host','127.0.0.1','--port',String(port)],{
  cwd:path.resolve('backend'),windowsHide:true,stdio:['ignore','pipe','pipe'],
  env:{...process.env,LITHUB_DATA_DIR:data,LITHUB_PROGRAM_DIR:root,LITHUB_PDF_DEFAULT_DIR:path.join(root,'pdfs'),LITHUB_INSTANCE_ID:instance}
});
let logs='';backend.stdout.on('data',b=>logs+=b);backend.stderr.on('data',b=>logs+=b);
let chrome,ws;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try {
  await waitForOwnedSidecar({baseURL:base,instanceId:instance,fetch,isAlive:()=>backend.exitCode===null});
  const debug=await selectSidecarPort();
  chrome=spawn(findBrowser(),['--headless=new','--disable-gpu','--no-first-run',`--user-data-dir=${path.join(root,'chrome')}`,`--remote-debugging-port=${debug}`,'about:blank'],{stdio:'ignore',windowsHide:true});
  let target;
  for(let i=0;i<100&&!target;i++) {try{target=(await(await fetch(`http://127.0.0.1:${debug}/json/list`)).json()).find(t=>t.type==='page');}catch{}if(!target)await sleep(100);}
  assert.ok(target);ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);
  let sequence=0;const pending=new Map(),errors=[];
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);};
  const send=(method,params={})=>new Promise(resolve=>{const id=++sequence;pending.set(id,resolve);ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.result?.exceptionDetails)throw Error(r.result.exceptionDetails.exception?.description);return r.result.result.value;};
  const keyEvent=(type,key,code,windowsVirtualKeyCode,modifiers=0)=>
    send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode,modifiers});
  const historyKey=async(key,modifiers=2)=>{
    const code=`Key${key.toUpperCase()}`,windowsVirtualKeyCode=key.toUpperCase().charCodeAt(0);
    await keyEvent('rawKeyDown',key,code,windowsVirtualKeyCode,modifiers);
    await keyEvent('keyUp',key,code,windowsVirtualKeyCode,modifiers);
  };
  const until=async(name,expression)=>{for(let i=0;i<140;i++){if(await evaluate(`typeof state !== 'undefined' && !!window.LithubAPI?.live && (${expression})`)){console.log('PASS '+name);return;}await sleep(60);}console.log('NOTE DIAGNOSTIC',await evaluate(`JSON.stringify({value:NoteEditor.getValue(),jobs:[...noteUploads.values()].map(j=>({status:j.status,stack:j.error?.stack})),errors:${JSON.stringify(errors)}})`));throw Error('Timeout: '+name);};
  await send('Runtime.enable');await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1400,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:base+'/#/library'});
  await until('application ready',`!!document.getElementById('view')`);
  await evaluate(`document.getElementById('view').innerHTML='<div id="editor-fixture" style="height:700px;display:flex"></div>';window.ed=document.getElementById('editor-fixture');window.changes=0;`);
  assert.equal(await evaluate(`NoteEditor.mount(ed,{value:'# Imported title\\n\\nHello **world**.\\n\\n- [ ] Task\\n\\n| A | B |\\n| --- | --- |\\n| 1 | 2 |',onChange:()=>changes++})`),true);
  await until('Muya mounts with real Markdown blocks',`NoteEditor._ready() && !!ed.querySelector('h1') && !!ed.querySelector('table')`);
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes('**world**'));
  for(const {markdown,selector,first,last} of [
    {markdown:'- Discovery\n- Execution',selector:'li .mu-content',first:'Discovery',last:'Execution'},
    {markdown:'| Discovery | Execution |\n| --- | --- |',selector:'td .mu-content',first:'Discovery',last:'Execution'},
  ]){
    const before=await evaluate(`(()=>{
      NoteEditor.setValue(${JSON.stringify(markdown)});
      const [start,end]=ed.querySelectorAll(${JSON.stringify(selector)});
      NoteEditor.focus();
      const firstText=document.createTreeWalker(start,NodeFilter.SHOW_TEXT).nextNode();
      const lastText=document.createTreeWalker(end,NodeFilter.SHOW_TEXT).nextNode();
      getSelection().setBaseAndExtent(firstText,0,lastText,lastText.length);
      const clipboard=NoteEditor._instance().editor.clipboard;
      const copy=clipboard.copyHandler;
      window.copiedNoteText='';
      clipboard.copyHandler=function(event){
        clipboard.copyHandler=copy;
        copy.call(this,event);
        window.copiedNoteText=event.clipboardData.getData('text/plain');
      };
      return NoteEditor.getValue();
    })()`);
    assert.equal(await evaluate(`NoteEditor._instance().editor.selection.getSelection()?.isSelectionInSameBlock`),false);
    const selected=await evaluate(`getSelection().toString()`);
    assert.ok(selected.includes(first)&&selected.includes(last),JSON.stringify(selected));
    await evaluate(`getSelection().anchorNode.parentElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Control',ctrlKey:true,bubbles:true,cancelable:true}))`);
    await keyEvent('rawKeyDown','Control','ControlLeft',17,2);
    assert.equal(await evaluate(`NoteEditor.getValue()`),before,'pressing Ctrl preserves the selected Markdown');
    assert.equal(await evaluate(`getSelection().toString()`),selected,'pressing Ctrl keeps the selection');
    await historyKey('c');
    await keyEvent('keyUp','Control','ControlLeft',17);
    const copied=await evaluate(`window.copiedNoteText`);
    assert.ok(copied.includes(first)&&copied.includes(last),'Ctrl+C copies both selected blocks');
    assert.equal(await evaluate(`NoteEditor.getValue()`),before,'copying does not edit the note');
  }
  console.log('PASS Ctrl and Ctrl+C preserve multi-block selections in lists and tables');
  const tableMarkdown='| 对象 | 签名 |\n| --- | --- |\n| 组件 | `<name, #inputs>` |\n| 源代码中的类 | `<class_name, #constructor_parameters>` |';
  const tableHTML='<table><thead><tr><th>对象</th><th>签名</th></tr></thead><tbody><tr><td>组件</td><td><code>&lt;name, #inputs&gt;</code></td></tr><tr><td>源代码中的类</td><td><code>&lt;class_name, #constructor_parameters&gt;</code></td></tr></tbody></table>';
  for(const html of ['',tableHTML]){
    await evaluate(`NoteEditor.setValue('');NoteEditor.focus();window.tablePaste=new DataTransfer();tablePaste.setData('text/plain',${JSON.stringify(tableMarkdown)});${html?`tablePaste.setData('text/html',${JSON.stringify(html)});`:''}
      ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:tablePaste,bubbles:true,cancelable:true}));`);
    await until((html?'web HTML':'plain Markdown')+' table paste creates editable table cells',
      `ed.querySelectorAll('.note-muya-host table').length===1 && ed.querySelectorAll('.note-muya-host table tr').length===3 && ed.querySelectorAll('.note-muya-host table tr')[0].querySelectorAll('td,th').length===2`);
    const saved=await evaluate(`NoteEditor.getValue()`);
    assert.ok(saved.includes('对象') && saved.includes('源代码中的类'));
    assert.ok(saved.includes('`<name, #inputs>`') && saved.includes('`<class_name, #constructor_parameters>`'),'table cells retain code and angle brackets');
    if(html){
      const tableShot=await send('Page.captureScreenshot',{format:'png'});
      mkdirSync(path.resolve('tests/.shots'),{recursive:true});writeFileSync(path.resolve('tests/.shots/note-table.png'),Buffer.from(tableShot.result.data,'base64'));
    }
    await historyKey('z');
    await until('table paste can be undone',`!ed.querySelector('.note-muya-host table') && !NoteEditor.getValue().includes('签名')`);
    await historyKey('y');
    await until('table paste can be redone',`ed.querySelectorAll('.note-muya-host table tr').length===3`);
    await evaluate(`NoteEditor.setMode('read')`);
    assert.equal(await evaluate(`ed.querySelectorAll('.note-md-preview table').length`),1,'pasted table renders in read mode');
    await evaluate(`NoteEditor.setMode('live');NoteEditor.setValue(${JSON.stringify(saved)})`);
    await until('table survives Markdown reload',`ed.querySelectorAll('.note-muya-host table tr').length===3`);
  }
  for(const {initial,text,tableCount} of [
    {initial:'',text:'|   |\n| - |',tableCount:1},
    {initial:'',text:'line one\nline two',tableCount:0},
    {initial:'```text\nliteral\n```',text:tableMarkdown,tableCount:0},
    {initial:'',text:'```markdown\n'+tableMarkdown+'\n```',tableCount:0},
  ]){
    await evaluate(`NoteEditor.setValue(${JSON.stringify(initial)});NoteEditor.focusEnd();window.tablePaste=new DataTransfer();tablePaste.setData('text/plain',${JSON.stringify(text)});
      ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:tablePaste,bubbles:true,cancelable:true}));`);
    await until('minimal table, soft breaks and literal code use the intended paste structure',
      `ed.querySelectorAll('.note-muya-host table').length===${tableCount} && (${tableCount}===1 || NoteEditor.getValue().includes(${JSON.stringify(text.split('\n')[0])}))`);
  }
  // Start the next fixture with a fresh editor, as switching notes does.
  await evaluate(`NoteEditor.mount(ed,{value:'',onChange:()=>changes++})`);
  const pastedMath=String.raw`FLARE 首先建立初始种子集合。

\\[ R_i=(I_i,C_i,S_i) \\]

- \\(I_i\\)：系统输入
- \\(C_i\\)：模型配置
- \\(S_i\\)：初始顺序`;
  await evaluate(`NoteEditor.setValue('');NoteEditor.focus();window.mathPaste=new DataTransfer();mathPaste.setData('text/plain',${JSON.stringify(pastedMath)});ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:mathPaste,bubbles:true,cancelable:true}))`);
  await until('ChatGPT escaped display and inline formulas render',`ed.querySelectorAll('.katex-display').length===1 && ed.querySelectorAll('.note-muya-host .katex').length===4`);
  await historyKey('z');
  await until('ChatGPT paste can be undone',`!NoteEditor.getValue().includes('FLARE')`);
  await historyKey('y');
  await until('ChatGPT paste can be redone',`ed.querySelectorAll('.note-muya-host .katex').length===4`);
  await evaluate(`NoteEditor.setMode('read')`);
  assert.equal(await evaluate(`ed.querySelectorAll('.note-md-preview .katex').length`),4,'ChatGPT formulas render in reading mode');
  const normalizedMath=await evaluate(`NoteEditor.getValue()`);
  await evaluate(`NoteEditor.setMode('live');NoteEditor.setValue(${JSON.stringify(normalizedMath)})`);
  assert.equal(await evaluate(`ed.querySelectorAll('.note-muya-host .katex').length`),4,'normalized Markdown renders after reload');
  await evaluate(`NoteEditor.setValue('');NoteEditor.focus();mathPaste=new DataTransfer();mathPaste.setData('text/plain',${JSON.stringify(pastedMath.replaceAll('\\\\','\\'))});ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:mathPaste,bubbles:true,cancelable:true}))`);
  await until('single-backslash LaTeX delimiters also render',`ed.querySelectorAll('.note-muya-host .katex').length===4`);
  await evaluate(`NoteEditor.setValue('');NoteEditor.focus();window.richPaste=new DataTransfer();richPaste.setData('text/plain','E=mc2');richPaste.setData('text/html','<p>公式</p><div class="katex-display"><span class="katex"><math><semantics><annotation encoding="application/x-tex">E=mc^2</annotation></semantics></math><span>E=mc2</span></span></div>');ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:richPaste,bubbles:true,cancelable:true}))`);
  await until('rich KaTeX paste uses original formula once',`ed.querySelectorAll('.note-muya-host .katex-display').length===1 && ed.querySelectorAll('.note-muya-host .katex').length===1`);
  await evaluate(`NoteEditor.setValue('Shortcut baseline');NoteEditor.focusEnd()`);
  await send('Input.insertText',{text:' typed'});
  await historyKey('z');
  await until('Ctrl+Z undoes native typing',`NoteEditor.getValue().trim()==='Shortcut baseline'`);
  await historyKey('y');
  await until('Ctrl+Y redoes native typing',`NoteEditor.getValue().includes(' typed')`);
  await historyKey('z');
  await historyKey('Z',10);
  await until('Ctrl+Shift+Z redoes native typing',`NoteEditor.getValue().includes(' typed')`);
  await evaluate(`NoteEditor.setMode('read')`);
  await historyKey('z');
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes(' typed'),'read mode does not change history');
  await evaluate(`NoteEditor.setMode('live');NoteEditor.focusEnd();NoteEditor.setEditable(false)`);
  await evaluate(`ed.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))`);
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes(' typed'),'locked editor does not undo');
  await evaluate(`NoteEditor.setEditable(true);NoteEditor.focusEnd()`);
  await historyKey('z');
  await until('history survives reading mode',`NoteEditor.getValue().trim()==='Shortcut baseline'`);
  await evaluate(`NoteEditor.setValue('Immediate baseline');NoteEditor.focusEnd();document.execCommand('insertText',false,' pending');ed.querySelector('.note-muya-host').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))`);
  await until('undo flushes edits before the next animation frame',`NoteEditor.getValue().trim()==='Immediate baseline'`);
  await evaluate(`ed.querySelector('.note-muya-host').dispatchEvent(new InputEvent('beforeinput',{inputType:'historyRedo',bubbles:true,cancelable:true}))`);
  await until('native history input uses model redo',`NoteEditor.getValue().includes(' pending')`);
  await evaluate(`ed.querySelector('.note-muya-host').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,isComposing:true,bubbles:true,cancelable:true}))`);
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes(' pending'),'IME composition does not trigger history');
  await evaluate(`ed.querySelector('.note-muya-host').dispatchEvent(new InputEvent('beforeinput',{inputType:'historyUndo',bubbles:true,cancelable:true}))`);
  await until('native history input uses model undo',`NoteEditor.getValue().trim()==='Immediate baseline'`);
  assert.equal(await evaluate(`(()=>{const field=document.createElement('input');ed.append(field);const e=new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true});field.dispatchEvent(e);field.remove();return e.defaultPrevented})()`),false,'embedded text fields retain browser undo');
  const mathInput='行内公式 $a+b$ 和 $ c+d $。\n\n$$E=mc^2$$\n\n$$\nx^2+y^2=z^2\n$$';
  await evaluate(`NoteEditor.setValue(${JSON.stringify(mathInput)})`);
  await until('single and multiline double-dollar math render as display blocks',`ed.querySelectorAll('.katex-display').length===2`);
  assert.equal(await evaluate(`ed.querySelectorAll('.mu-paragraph .katex:not(.katex-display .katex)').length`),2,'single dollar formulas stay inline, including surrounding spaces');
  assert.equal(await evaluate(`[...ed.querySelectorAll('.mu-math-preview')].every(preview=>{const r=preview.getBoundingClientRect(),parts=[...preview.querySelectorAll('.katex-html > .base')].map(el=>el.getBoundingClientRect());return parts.length && Math.abs((Math.min(...parts.map(p=>p.left))+Math.max(...parts.map(p=>p.right)))/2-(r.left+r.width/2))<2})`),true,'display formula glyphs are centered within their own row');
  await evaluate(`NoteEditor.setMode('read')`);
  assert.equal(await evaluate(`ed.querySelectorAll('.note-md-preview .katex-display').length`),2,'reading mode uses the same display-math grammar');
  await evaluate(`NoteEditor.setMode('live');NoteEditor.setValue('');NoteEditor.focus()`);
  await send('Input.insertText',{text:'$$ E=mc^2 $$'});
  await until('typed double-dollar formula becomes a native centered block',`ed.querySelectorAll('.mu-math-block .katex-display').length===1`);
  assert.equal(await evaluate(`getComputedStyle(ed.querySelector('.mu-math-preview')).textAlign`),'center');
  await historyKey('z');
  await until('formula conversion supports native undo',`!ed.querySelector('.mu-math-block')`);
  await historyKey('y');
  await until('formula conversion supports native redo',`!!ed.querySelector('.mu-math-block .katex-display')`);
  await evaluate(`NoteEditor.setValue('');NoteEditor.focus();window.mathClipboard=new DataTransfer();mathClipboard.setData('text/plain','$$a^2+b^2=c^2$$');
    ed.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:mathClipboard,bubbles:true,cancelable:true}));`);
  await until('pasted double-dollar formula becomes a native display block',`!!ed.querySelector('.mu-math-block .katex-display')`);
  const literalMath='`$$inline_code$$`\n\n```tex\n$$code_block$$\n```\n\n\\$\\$escaped\\$\\$';
  await evaluate(`NoteEditor.setValue(${JSON.stringify(literalMath)})`);
  assert.equal(await evaluate(`ed.querySelectorAll('.note-muya-host .katex-display').length`),0,'literal dollars in code and escaped text remain unchanged');
  await evaluate(`NoteEditor.setMode('read')`);
  assert.equal(await evaluate(`ed.querySelectorAll('.note-md-preview .katex-display').length`),0,'reading mode preserves literal dollars in code and escaped text');
  await evaluate(`NoteEditor.setMode('live');NoteEditor.setValue('');NoteEditor.focus()`);
  for(const text of '$$a+b$$')await send('Input.insertText',{text});
  await until('character-by-character display math input works with native pairing',`!!ed.querySelector('.mu-math-block .katex-display')`);
  await evaluate(`NoteEditor.setValue('Typing here');NoteEditor.focus()`);
  await send('Input.insertText',{text:'A'});
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes('A'),'latest native input included immediately');
  await until('native typing emits change',`changes>0`);
  await evaluate(`NoteEditor.setValue('# Reading mode\\n\\nNew content');NoteEditor.setMode('read');`);
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes('New content'));
  await evaluate(`NoteEditor.setMode('live')`);
  await until('reading mode returns to native editor',`ed.querySelector('h1')?.textContent.includes('Reading mode')`);
  assert.equal(await evaluate(`!!ed.querySelector('textarea')`),false);
  await evaluate(`NoteEditor.setEditable(false)`);
  assert.equal(await evaluate(`!ed.querySelector('.note-muya-host').inert`),false);
  await evaluate(`NoteEditor.setEditable(true);NoteEditor.focus();`);
  await evaluate(`NoteEditor.insertValue(' inserted **native** text')`);
  await until('native Markdown insertion completes',`NoteEditor.getValue().includes('inserted')`);
  await evaluate(`NoteEditor._instance().undo()`);
  await until('native undo retains host persistence history',`!NoteEditor.getValue().includes('inserted')`);
  await evaluate(`NoteEditor._instance().redo()`);
  await until('native redo restores formatted insertion',`NoteEditor.getValue().includes('inserted **native**')`);
  await evaluate(`NoteEditor.setValue('Fresh destination');NoteEditor.focusEnd();window.pendingInsertion=NoteEditor.insertValue('late insertion');NoteEditor.setValue('Another note');`);
  await evaluate(`pendingInsertion`);
  assert.equal((await evaluate(`NoteEditor.getValue()`)).trim(),'Another note');
  await evaluate(`NoteEditor.setValue('![Owned image](http://127.0.0.1:9999/api/notes/image/'+'a'.repeat(32)+'.png)')`);
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes('](/api/notes/image/'));
  await evaluate(`NoteEditor.destroy()`);
  assert.equal(await evaluate(`NoteEditor.isMounted()`),false);
  assert.equal(await evaluate(`document.querySelectorAll('.mu-float-wrapper,.mu-front-button-wrapper,.mu-transformer').length`),0,'destroy must remove native floating UI and image handles');
  await evaluate(`location.hash='#/note/p1'`);
  await until('real note page and import action ready',`noteState.ready && NoteEditor._ready() && !!document.querySelector('[data-action="note-import"]')`);
  await evaluate(`NoteEditor.setValue(${JSON.stringify(mathInput)});markNoteDirty();saveCurrentNote(true)`);
  assert.ok((await evaluate(`LithubAPI.notes('p1')`)).some(note=>note.content.includes('E=mc^2')&&note.content.includes('$$')),'display formulas persist as Markdown');
  await evaluate(`location.hash='#/library'`);
  await until('formula note unmounts before reopening',`!NoteEditor.isMounted()`);
  await evaluate(`location.hash='#/note/p1'`);
  await until('inline and display math survive saving and reopening',`noteState.ready && document.querySelectorAll('.note-muya-host .katex-display').length===2 && document.querySelectorAll('.note-muya-host .mu-paragraph .katex').length===2`);
  await evaluate(`(async()=>{NoteEditor.setValue('Image upload fixture');NoteEditor.focusEnd();
    window.imageCanvas=document.createElement('canvas');imageCanvas.width=96;imageCanvas.height=48;
    imageCanvas.getContext('2d').fillRect(0,0,96,48);
    window.imageBlob=await new Promise(r=>imageCanvas.toBlob(r,'image/png'));
    await handleNoteImageFiles([new File([imageBlob],'inserted.png',{type:'image/png'})]);})()`);
  await until('real image upload writes the note',`noteUploads.size===0 && NoteEditor.getValue().includes('![inserted]')`);
  await until('uploaded image actually loads in live editor',`[...document.querySelectorAll('.note-muya-host img')].some(img=>img.complete && img.naturalWidth===96 && img.naturalHeight===48)`);
  await evaluate(`window.imageMarkdown=NoteEditor.getValue();window.imagePath=new URL(document.querySelector('.note-muya-host img').src).pathname`);
  assert.equal(await evaluate(`imageMarkdown.includes(location.origin)`),false,'stored Markdown must not bind the current service port');
  await evaluate(`saveCurrentNote(true)`);
  assert.ok((await evaluate(`LithubAPI.notes('p1')`)).some(n=>n.content.includes('![inserted]')&&!n.content.includes(base)));
  await evaluate(`NoteEditor.setMode('read')`);
  await until('uploaded image loads in read mode',`[...document.querySelectorAll('.note-md-preview img')].some(img=>img.complete && img.naturalWidth===96)`);
  await evaluate(`NoteEditor.setMode('live');NoteEditor.setValue(imageMarkdown.replace(imagePath,'http://127.0.0.1:9999'+imagePath))`);
  await until('old service ports resolve to the active server',`[...document.querySelectorAll('.note-muya-host img')].some(img=>img.src.startsWith(location.origin+'/api/notes/image/') && img.complete && img.naturalWidth===96)`);
  assert.equal(await evaluate(`NoteEditor.getValue().includes(':9999')`),false);
  await evaluate(`NoteEditor.setValue(imageMarkdown.replace(imagePath,'file://'+imagePath))`);
  await until('owned file URLs recover as HTTP attachments',`[...document.querySelectorAll('.note-muya-host img')].some(img=>img.src.startsWith(location.origin+'/api/notes/image/') && img.complete && img.naturalWidth===96)`);
  await evaluate(`location.hash='#/library'`);
  await until('leaving image note releases editor',`!NoteEditor.isMounted()`);
  await evaluate(`location.hash='#/note/p1'`);
  await until('saved image loads after reopening note',`noteState.ready && [...document.querySelectorAll('.note-muya-host img')].some(img=>img.complete && img.naturalWidth===96)`);
  await evaluate(`NoteEditor.focusEnd();window.imageClipboard=new DataTransfer();imageClipboard.items.add(new File([imageBlob],'pasted.png',{type:'image/png'}));
    document.querySelector('.note-muya-host').dispatchEvent(new ClipboardEvent('paste',{clipboardData:imageClipboard,bubbles:true,cancelable:true}));`);
  await until('pasted image uploads and actually loads',`noteUploads.size===0 && NoteEditor.getValue().includes('![pasted]') && [...document.querySelectorAll('.note-muya-host img')].filter(img=>img.complete && img.naturalWidth===96).length>=2`);
  await evaluate(`saveCurrentNote(true)`);
  await evaluate(`document.getElementById('view').innerHTML='';mountNotePanel(state.db.papers[0])`);
  await until('pasted image reopens in the real notes sidebar',`NoteEditor._ready() && [...document.querySelectorAll('#note-panel img')].some(img=>img.alt==='pasted' && img.complete && img.naturalWidth===96)`);
  await evaluate(`window.pastedImage=[...document.querySelectorAll('#note-panel img')].find(img=>img.alt==='pasted');pastedImage.scrollIntoView({block:'center'});pastedImage.click()`);
  await until('clicking pasted image exposes native resize handles',`document.querySelectorAll('.mu-transformer .bar').length===2`);
  assert.equal(await evaluate(`(()=>{const b=document.querySelector('.mu-transformer .right'),r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`),true,'native resize handle must receive the pointer above the note panel');
  const grip=await evaluate(`(()=>{const r=document.querySelector('.mu-transformer .right').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await send('Input.dispatchMouseEvent',{type:'mousePressed',...grip,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:grip.x-32,y:grip.y,buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:grip.x-32,y:grip.y,button:'left',clickCount:1});
  await until('dragging pasted image persists its width',`NoteEditor.getValue().includes('width="64"')`);
  await historyKey('z');
  await until('image resize supports undo',`!NoteEditor.getValue().includes('width="64"')`);
  await historyKey('y');
  await until('image resize supports redo',`NoteEditor.getValue().includes('width="64"')`);
  await evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))`);
  await historyKey('z');
  assert.ok((await evaluate(`NoteEditor.getValue()`)).includes('width="64"'),'clicking outside the note releases history shortcut ownership');
  await evaluate(`saveCurrentNote(true)`);
  assert.ok((await evaluate(`LithubAPI.notes('p1')`)).some(n=>n.content.includes('width="64"')&&!n.content.includes(base)));
  await evaluate(`NoteEditor.setMode('read')`);
  await until('read mode retains the resized image and aspect ratio',`[...document.querySelectorAll('#note-panel .note-md-preview img')].some(img=>img.alt==='pasted' && Math.abs(img.getBoundingClientRect().width-64)<1 && Math.abs(img.getBoundingClientRect().height-32)<1)`);
  await evaluate(`closeNotePanel();mountNotePage(state.db.papers[0])`);
  await until('note page restores after sidebar image test',`NoteEditor._ready() && !document.querySelector('#note-panel')`);
  await until('resized image survives reopening the note',`[...document.querySelectorAll('#note-body img')].some(img=>img.alt==='pasted' && img.complete && img.getAttribute('width')==='64')`);
  await evaluate(`noteState.mode='live';layoutNoteMode()`);
  // Native history must survive asynchronous uploads, including typing while the
  // upload is in flight. A successful upload is not a new document load.
  await evaluate(`window.realUpload=LithubAPI.uploadNoteImage;window.realImport=LithubAPI.importNote;
    NoteEditor.setValue('Upload history');NoteEditor.focusEnd();markNoteDirty();
    LithubAPI.uploadNoteImage=async(...args)=>{await new Promise(r=>window.finishUpload=r);return realUpload(...args)};
    void handleNoteImageFiles([new File([imageBlob],'history.png',{type:'image/png'})]);`);
  await until('delayed image upload started',`typeof finishUpload==='function'`);
  await evaluate(`NoteEditor.focusEnd();NoteEditor._instance().editor.history.cutoff()`);
  await send('Input.insertText',{text:' Text typed during upload.'});
  await evaluate(`finishUpload()`);
  await until('image completion retains typed text',`noteUploads.size===0 && NoteEditor.getValue().includes('![history]') && NoteEditor.getValue().includes('Text typed during upload.')`);
  assert.equal(await evaluate(`NoteEditor._instance().editor.history.canUndo()`),true,'upload completion must retain native undo');
  assert.equal(await evaluate(`(()=>{const s=NoteEditor._instance().editor.selection.getSelection();return s.anchor.offset===s.anchorBlock.text.length && s.anchorBlock.text.endsWith('Text typed during upload.')})()`),true,'completion must retain the caret after the typed text');
  await evaluate(`window.beforeUploadUndo=NoteEditor.getValue()`);
  await historyKey('z');
  assert.equal(await evaluate(`NoteEditor.getValue().includes('Text typed during upload.')`),false,'undo still removes text typed during upload');
  assert.equal(await evaluate(`NoteEditor.getValue().includes('图片上传中')`),false,'undo must not resurrect an obsolete upload placeholder');
  await historyKey('z');
  assert.equal(await evaluate(`NoteEditor.getValue().includes('![history]')`),false,'undo removes the completed image insertion');
  await historyKey('y');await historyKey('y');
  assert.equal(await evaluate(`NoteEditor.getValue()===beforeUploadUndo`),true,'redo restores the completed image and text without placeholders');
  await evaluate(`LithubAPI.uploadNoteImage=realUpload`);
  await evaluate(`NoteEditor.setValue('Undo a pending upload');NoteEditor.focusEnd();markNoteDirty();
    window.finishUndoneUpload=null;LithubAPI.uploadNoteImage=async(...args)=>{await new Promise(r=>finishUndoneUpload=r);return realUpload(...args)};
    void handleNoteImageFiles([new File([imageBlob],'undone.png',{type:'image/png'})]);`);
  await until('upload starts before undo',`!!finishUndoneUpload`);
  await evaluate(`NoteEditor._instance().undo();finishUndoneUpload()`);
  await until('upload finishes after its insertion was undone',`noteUploads.size===0 && !NoteEditor.getValue().includes('图片上传中')`);
  await evaluate(`NoteEditor._instance().redo()`);
  await until('redo resolves an already completed image upload',`NoteEditor.getValue().includes('![undone]') && !NoteEditor.getValue().includes('图片上传中')`);
  await evaluate(`LithubAPI.uploadNoteImage=realUpload`);
  await evaluate(`(async()=>{window.batchOwner=noteState.currentId;await createNote();window.batchOther=noteState.currentId;await switchNote(batchOwner);
    window.batch=handleNoteImageFiles([new File([imageBlob],'batch-one.png',{type:'image/png'}),new File([imageBlob],'batch-two.png',{type:'image/png'})]);
    switchNote(batchOther);await batch;})()`);
  await until('batch uploads finish on their original note',`noteUploads.size===0`);
  assert.equal(await evaluate(`NoteEditor.getValue().includes('图片上传中') || NoteEditor.getValue().includes('batch-')`),false,'a multi-file paste must not insert into a newly selected note');
  await evaluate(`switchNote(batchOwner)`);
  await until('both images return to the original note',`NoteEditor.getValue().includes('![batch-one]') && NoteEditor.getValue().includes('![batch-two]')`);
  await evaluate(`LithubAPI.uploadNoteImage=(blob,name,signal)=>new Promise((resolve,reject)=>{window.cancelSignal=signal;signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError')))});
    void handleNoteImageFiles([new File([imageBlob],'cancel.png',{type:'image/png'})]);`);
  await until('cancel test upload is in progress',`typeof cancelSignal!=='undefined'`);
  assert.equal(await evaluate(`prepareForUpdate()`),false,'an app update cannot interrupt an image upload');
  await evaluate(`cancelNoteUpload([...noteUploads.keys()][0])`);
  await until('cancel aborts request and removes placeholder',`cancelSignal.aborted && noteUploads.size===0 && !NoteEditor.getValue().includes('图片上传中')`);
  await evaluate(`LithubAPI.uploadNoteImage=realUpload`);
  // Editing the current note while another MD import is in flight must be saved
  // before selecting the imported note.
  await evaluate(`window.importSource=noteState.currentId;
    LithubAPI.importNote=async(...args)=>{await new Promise(r=>window.finishImport=r);return realImport(...args)};
    void importNoteFiles([new File(['Imported delayed note'],'delayed.md')]);`);
  await until('delayed import started',`typeof finishImport==='function'`);
  await evaluate(`NoteEditor.focusEnd()`);
  await send('Input.insertText',{text:' Last edit before import finished.'});
  assert.equal(await evaluate(`NoteEditor.getValue().includes('Last edit before import finished.')`),true,'native input during import reaches the active note');
  await evaluate(`finishImport()`);
  await until('delayed import selected',`NoteEditor.getValue().includes('Imported delayed note')`);
  await evaluate(`flushNoteEditor()`);
  await until('edits made during import persisted',`(async()=> (await LithubAPI.notes('p1')).find(n=>n.id===importSource).content.includes('Last edit before import finished.'))()`);
  await evaluate(`LithubAPI.importNote=realImport;noteState.mode='live';layoutNoteMode()`);
  await evaluate(`window.originalNote=noteState.currentId;NoteEditor.setValue('Existing note stays intact');markNoteDirty();`);
  await evaluate(`importNoteFiles([new File(['# Imported MD\\n\\nLoaded from an external file.'],'external.md',{type:'text/markdown'})])`);
  await until('MD import creates a separate editable note',`noteState.currentId!==originalNote && NoteEditor.getValue().includes('Loaded from an external file.') && document.getElementById('note-title').value==='external'`);
  assert.ok((await evaluate(`LithubAPI.notes('p1')`)).some(n=>n.content.includes('Existing note stays intact')));
  await evaluate(`NoteEditor.focusEnd()`);
  await send('Input.insertText',{text:' Persisted edit.'});
  await evaluate(`saveCurrentNote(true)`);
  assert.ok((await evaluate(`LithubAPI.notes('p1')`)).some(n=>n.content.includes('Persisted edit.')));
  await evaluate(`location.hash='#/library'`);
  await until('leaving notes releases editor',`!NoteEditor.isMounted()`);
  await evaluate(`location.hash='#/note/p1'`);
  await until('saved imported note survives reopening',`noteState.ready && NoteEditor.getValue().includes('Persisted edit.')`);
  await evaluate(`document.querySelector('#note-title').focus();window.imeConfirm=new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true});document.activeElement.dispatchEvent(imeConfirm)`);
  assert.equal(await evaluate(`document.activeElement.id==='note-title' && !imeConfirm.defaultPrevented`),true,'IME confirmation must not blur the note title');
  await evaluate(`window.nativeDropReached=false;window.dragData=new DataTransfer();dragData.setData('text/plain','dragged text');
    document.querySelector('.note-muya-host').addEventListener('drop',()=>nativeDropReached=true,{once:true});
    document.querySelector('.note-muya-host').dispatchEvent(new DragEvent('drop',{dataTransfer:dragData,bubbles:true,cancelable:true}));`);
  assert.equal(await evaluate(`nativeDropReached`),true,'text drop must reach the native editor');
  await evaluate(`location.hash='#/note/p2'`);
  await until('single-note library opens',`noteState.paperId==='p2' && noteState.ready`);
  await evaluate(`deleteCurrentNote()`);
  assert.equal(await evaluate(`noteState.currentId===null && document.querySelector('#note-title').readOnly && document.querySelector('.note-muya-host').inert`),true,'empty editor is locked after deleting the last note');
  await evaluate(`createNote()`);
  assert.equal(await evaluate(`noteState.ready && !document.querySelector('#note-title').readOnly && !document.querySelector('.note-muya-host').inert`),true,'creating a new note restores editable controls');
  await evaluate(`location.hash='#/note/p1'`);
  await until('primary note reopens',`noteState.paperId==='p1' && noteState.ready`);
  await evaluate(`NoteEditor.setValue('# Notes editor\\n\\n## Research findings\\n\\nText with **bold**, *italic* and $a^2+b^2=c^2$.\\n\\n- [x] Review completed\\n- [ ] Add experiments\\n\\n| Model | Result |\\n| --- | --- |\\n| Baseline | 82% |\\n\\n:::');markNoteDirty();`);
  await until('native math and headings render',`document.querySelector('.note-muya-host .katex') && document.querySelector('.note-muya-host table') && document.querySelectorAll('#note-outline-list button').length===2`);
  assert.equal(await evaluate(`[...document.querySelectorAll('.note-muya-host [contenteditable="false"]')].length>0`),true,'native read-only math and rendering widgets keep their editing boundaries');
  assert.equal(await evaluate(`(()=>{const box=document.querySelector('.mu-task-list-checkbox'),s=getComputedStyle(box,'::before');return s.borderTopStyle==='solid' && s.borderTopWidth==='2px' && s.borderTopColor!=='rgba(0, 0, 0, 0)'})()`),true,'task checkboxes have a visible outline');
  await evaluate(`document.querySelector('.mu-task-list-checkbox').click()`);
  await until('task checkbox toggles Markdown',`NoteEditor.getValue().includes('[ ] Review completed')`);
  await evaluate(`document.querySelector('.mu-task-list-checkbox').click()`);
  await until('task checkbox toggles back',`NoteEditor.getValue().includes('[x] Review completed')`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.mu-float-wrapper')).zIndex==='330'`),true,'native formatting popups stay above the notes sidebar');
  await evaluate(`document.documentElement.dataset.theme='dark'`);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.note-muya-host h1')).color==='rgb(236, 230, 216)'`),true,'native headings use the app dark text color');
  await evaluate(`document.documentElement.dataset.theme='light'`);
  const shot=await send('Page.captureScreenshot',{format:'png'});
  mkdirSync(path.resolve('tests/.shots'),{recursive:true});writeFileSync(path.resolve('tests/.shots/muya-note.png'),Buffer.from(shot.result.data,'base64'));
  console.log('PASS Muya native input/modes/lock/insertion, MD import, original preservation, backend save and reopening');
  assert.deepEqual(errors,[]);

} catch(error) {throw Error(error.message+'\\n'+logs.slice(-1800));}
finally {
  if (ws?.readyState === WebSocket.OPEN) {ws.send(JSON.stringify({id:999999,method:'Browser.close'}));await sleep(800);}
  ws?.close();
  for(const child of [chrome,backend])if(child && child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}
  await sleep(800);
  const {rm}=await import('node:fs/promises');
  await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:150});
}
