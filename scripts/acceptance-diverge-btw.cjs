const fs=require('node:fs'); const path=require('node:path'); const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
// Opt-in live acceptance: the caller supplies an isolated runtime with model.conf.
const os=require('node:os');
if (!process.env.ATOMIX_ROOT) throw new Error('Set ATOMIX_ROOT to an isolated atomix-live-acceptance-* temporary directory');
const root=fs.realpathSync(process.env.ATOMIX_ROOT);
const temp=fs.realpathSync(os.tmpdir());
if (!root.startsWith(temp+path.sep) || !path.basename(root).startsWith('atomix-live-acceptance-')) {
 throw new Error('Live acceptance requires a dedicated temporary runtime, never the normal user root');
}
const coreModule=require.resolve('atomix-core');
process.env.ATOMIX_ROOT=root;process.env.ATOMIX_LLM_LOG_ROOT=root;
const {AtomixCore}=require(coreModule);
const cwd=path.join(root,'workspace');
fs.mkdirSync(cwd,{recursive:true});
const config={workingDir:cwd,multiSession:true,useTools:['Bash','Read'],permissionMode:'free-style',logLevel:'none',btw:{maxSteps:4,timeoutMs:60000}};
const core=new AtomixCore(config);
function waiter(event,predicate=()=>true,ms=150000){return new Promise((resolve,reject)=>{
 const timer=setTimeout(()=>{core.off(event,listener);reject(new Error('timeout: '+event));},ms);
 const listener=data=>{if(predicate(data)){clearTimeout(timer);core.off(event,listener);resolve(data);}};
 core.on(event,listener);
});}
(async()=>{
 let watchdog=setTimeout(()=>{console.error('WATCHDOG');process.exit(2)},180000);
 try{
  fs.writeFileSync(path.join(cwd,'side.txt'),'SIDE_READ_VERIFIED_9462\n');
  await core.createSession();const parent=core.getCurrentSessionId();
  let chunks='',bashCalls=0; const errors=[]; const trace=[];
  core.on('message:text:chunk',e=>{chunks+=e.delta??'';});
  core.on('session:error',e=>errors.push(e.type+':'+(e.error?.code??'')));
  core.on('tool:execution:start',e=>{if(e.toolName==='Bash')bashCalls++;trace.push(['tool',e.toolName,core.getCurrentSessionId()]);});
  core.on('diverge:status',e=>{trace.push(['diverge',e.status,core.getCurrentSessionId()]);console.log('BRANCH_STATUS',e.status);});
  core.on('btw:ended',e=>{trace.push(['btw',e.status,core.getCurrentSessionId()]);console.log('BTW_STATUS',e.status);});
  const toolStarted=waiter('tool:execution:start',e=>e.toolName==='Bash');
  core.processUserInput('Use Bash exactly once to run `sleep 45; printf MAIN_TOOL_DONE`. Wait for its result. Then answer exactly MAIN_DONE. Do not call any other tools or repeat Bash. This is an isolated concurrency acceptance test.');
  await toolStarted; console.log('MAIN_BASH_STARTED');
  const sideDone=waiter('btw:ended');
  const side=core.requestBtw('Use Read to read '+path.join(cwd,'side.txt')+'. Reply with its exact contents. Do not execute or discuss the main task.');
  const sideResult=await sideDone;assert.equal(sideResult.status,'completed');
  const record=core.readBtw(side.threadId);
  assert.ok(record.requests[0].tools?.some(t=>t.name==='Read'),'BTW must actually read the file');
  assert.match(JSON.stringify(record.messages.filter(m=>m.type==='assistant')),/SIDE_READ_VERIFIED_9462/);
  assert.equal(core.getCurrentSessionId(),parent);
  assert.ok(core.hasRunningForeground(),'BTW must finish during the foreground tool');
  const branched=waiter('session:diverged');
  const childIdle=waiter('state:update',e=>e.state==='idle'&&core.getCurrentSessionId()!==parent);
  core.requestDiverge(); const branch=await branched; await childIdle;
  assert.notEqual(branch.sessionId,parent);assert.equal(bashCalls,1,'continuation must consume existing tool results');
  assert.deepEqual(errors,[]);
  assert.deepEqual(trace.filter(item=>item[0]==='tool').map(item=>item[1]),['Bash'],'BTW tool events must not enter the main tool channel');
  assert.ok(!chunks.includes('SIDE_READ_VERIFIED_9462'),'side stream leaked into main chunks');
  const childHistory=core.getMessageHistory();
  assert.match(JSON.stringify(childHistory.filter(m=>m.type==='assistant')),/MAIN_DONE/);
  assert.ok(!JSON.stringify(childHistory).includes('SIDE_READ_VERIFIED_9462'),'side messages leaked into main history');
  assert.ok(core.listBtw().some(t=>t.inheritedFrom?.threadId===side.threadId),'completed side thread must be inherited');
  const resumeScript=`const {AtomixCore}=require(${JSON.stringify(coreModule)});const c=new AtomixCore(${JSON.stringify(config)});(async()=>{try{await c.createSession(${JSON.stringify(parent)});const h=c.getMessageHistory();console.log('PARENT_RESULT '+JSON.stringify({id:c.getCurrentSessionId(),messages:h,checkpoint:await c.captureCheckpoint()}));}finally{await c.dispose()}})().catch(()=>process.exitCode=1);`;
  const restored=await new Promise((resolve,reject)=>{const p=spawn(process.execPath,['-e',resumeScript],{env:process.env});let out='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',()=>{});p.on('error',reject);p.on('exit',code=>{if(code!==0)return reject(new Error('parent resume subprocess failed'));const line=out.split('\n').find(l=>l.startsWith('PARENT_RESULT '));if(!line)return reject(new Error('no parent resume result'));resolve(JSON.parse(line.slice(14)));});});
  assert.equal(restored.id,parent);assert.ok(restored.messages.length<childHistory.length,'parent remains before child final answer');
  let copiedLogs=0;
  function normalizeCopiedLogs(actual,expected){
   if(typeof actual==='string' && typeof expected==='string' && actual!==expected && /\/atomix-cmd-[0-9a-f]{8}\.log$/.test(expected)){
    assert.ok(actual.includes('/session-data/'+branch.sessionId+'/assets/tool-output/'),'log must be owned by the child');
    const manifest=restored.checkpoint.commandLogs.find(log=>log.sourcePath===expected && !log.missing);
    assert.ok(manifest,'restored parent must retain the checkpoint log snapshot');
    const projectDirectory=fs.readdirSync(path.join(root,'history')).map(name=>path.join(root,'history',name)).find(dir=>fs.existsSync(path.join(dir,'session-data',parent)));
    assert.ok(projectDirectory,'parent session assets must exist');
    const saved=path.join(projectDirectory,'session-data',parent,manifest.file);
    assert.notEqual(fs.statSync(actual).ino,fs.statSync(saved).ino,'child log must be an independent copy');
    assert.deepEqual(fs.readFileSync(actual),fs.readFileSync(saved),'checkpoint log contents must be preserved after runtime log cleanup');
    copiedLogs++;return expected;
   }
   if(Array.isArray(actual))return actual.map((v,i)=>normalizeCopiedLogs(v,expected?.[i]));
   if(actual && typeof actual==='object')return Object.fromEntries(Object.entries(actual).map(([k,v])=>[k,normalizeCopiedLogs(v,expected?.[k])]));
   return actual;
  }
  assert.deepEqual(normalizeCopiedLogs(childHistory.slice(0,restored.messages.length),restored.messages),restored.messages,'child inherits complete parent checkpoint, relocating owned logs');
  assert.ok(copiedLogs>0,'Bash log must be copied into child assets');
  const result={passed:true,copiedLogs,parent,child:branch.sessionId,bashCalls,btwTools:record.requests[0].tools.map(t=>t.name),parentMessages:restored.messages.length,childMessages:childHistory.length,trace};
  fs.writeFileSync(path.join(root,'acceptance-result.json'),JSON.stringify(result,null,2));console.log('LIVE_DIVERGE_PASS',JSON.stringify(result));
 }finally{clearTimeout(watchdog);core.interruptSession();await core.dispose();}
})().catch(e=>{console.error('LIVE_DIVERGE_FAIL',e.message);process.exitCode=1;});
