import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {pages,connect} from './cdp.mjs';
import {LocalMetrics,threadId,StreamRate} from './metrics.mjs';

const dir=path.join(process.env.LOCALAPPDATA,'CodexCapsule');
await fs.mkdir(dir,{recursive:true});
const stop=path.join(dir,'stop.signal'), status=path.join(dir,'status.json');
const desktopPid=Number(process.argv[2]);
if(!Number.isSafeInteger(desktopPid)||desktopPid<1)throw Error('Start Capsule using its installed launcher.');
const uid=createHash('sha256').update(dir.toLowerCase()).digest('hex').slice(0,20);
// A local named pipe is used solely as a per-user single-instance lock.
const lock=net.createServer(socket=>socket.destroy());
try{await new Promise((ok,no)=>lock.once('error',no).listen('\\\\.\\pipe\\codex-capsule-'+uid,ok))}
catch(e){if(e.code==='EADDRINUSE')process.exit(0);throw e}
const renderer=await fs.readFile(new URL('./renderer.js',import.meta.url),'utf8');
const api="window[Symbol.for('codex-capsule.local.v1')]";
const metrics=new LocalMetrics(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),process.env.APPDATA);
const clients=new Map();let nextScan=0,lastStatus='',closed=false;
const shutdown=new AbortController();
function stopWorker(){closed=true;shutdown.abort()}
process.stdin.once('end',stopWorker);
process.stdin.resume();
process.on('SIGTERM',stopWorker);process.on('SIGINT',stopWorker);
async function report(state){
  if(state===lastStatus)return;
  await fs.writeFile(status,JSON.stringify({version:'0.2.0',pid:process.pid,desktopPid,state,updatedAt:new Date().toISOString()}));
  lastStatus=state;
}
try{
  while(!closed){
    if(await fs.stat(stop).then(()=>true,()=>false))break;
    if(Date.now()>=nextScan){
      const list=await pages(process.env.LOCALAPPDATA,desktopPid).catch(()=>[]);
      const current=new Set(list.map(p=>p.webSocketDebuggerUrl));
      for(const [url,c] of clients){if(!current.has(url)){c.close();clients.delete(url)}}
      for(const p of list){
        if(clients.has(p.webSocketDebuggerUrl))continue;
        const c=await connect(p).catch(()=>null);if(c)clients.set(p.webSocketDebuggerUrl,c);
      }
      nextScan=Date.now()+5000;
    }
    let active=false;const cycle=performance.now();
    for(const [url,c] of clients){
      try{
        let id=await c.evaluate(`document.hidden?null:(${api}?${api}.current():(document.querySelector('[data-composer-placement]')?'install':null))`);
        if(id==='install'){await c.evaluate(renderer);id=await c.evaluate(api+'.current()')}
        if(id!=='home'&&!threadId.test(id)){c.streamRate?.sample(null);continue}
        active=true;
        const data=await metrics.read(id,await c.evaluate(api+"?.wantsContent?.()===true"));
        c.streamRate??=new StreamRate();
        const sample=data.speed?.kind!=='family'&&data.running&&data.turn?await c.evaluate(api+'?.streamSample?.('+[id,data.turn,data.finishedItem,data.sentAt].map(x=>JSON.stringify(x)).join(',')+')'):null;
        if(data.sentAt&&(data.running||data.ttftSource==='summary')){
          const wait=await c.evaluate(api+'?.observedWait?.('+[id,data.turn,data.sentAt].map(x=>JSON.stringify(x)).join(',')+')');
          if(Number.isFinite(wait?.ms)&&(data.ttft==null||
              (wait.source==='summaryDelta'&&(data.ttftSource==='summary'||wait.ms<data.ttft)))){
            data.ttft=wait.ms;data.ttftSource=wait.source;
          }
        }
        const live=c.streamRate.sample(sample);
        if(live)data.speed=live;
        await c.evaluate(api+'?.apply('+JSON.stringify(id)+','+JSON.stringify(data)+')');
      }catch{c.close();clients.delete(url)}
    }
    await report(active?'active':'waiting');
    await sleep(active?Math.max(100,1000-(performance.now()-cycle)):3500,null,{signal:shutdown.signal}).catch(e=>{if(e.name!=='AbortError')throw e});
  }
}finally{
  for(const c of clients.values()){await c.evaluate(api+'?.dispose()').catch(()=>{});c.close()}
  lock.close();await report('stopped');
}
