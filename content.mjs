import fs from 'node:fs/promises';
import {isMainThread,parentPort,Worker} from 'node:worker_threads';
import {createRequire} from 'node:module';
import {canResume,consumeLines,fileVersion,isCompressedTranscript,readCompressedTranscript,sameVersion} from './transcript.mjs';

let tokenizer;
const require=createRequire(import.meta.url);
const empty=()=>({text:{},images:0,files:0,audio:0,opaque:0,unknown:0,partial:false});
function addText(stats,key,value){
  if(typeof value!=='string'||!value)return;
  // Embedded binary data is never tokenized as if it had been typed out.
  const text=value.replace(/data:[\w.+/-]+;base64,[\w+/=\r\n]+/g,' ');
  tokenizer??=require('./tokenizer.cjs');
  let n=0;
  for(let i=0;i<text.length;i+=32768)
    n+=tokenizer.countTokens(text.slice(i,i+32768),{disallowedSpecial:new Set()});
  stats.text[key]=(stats.text[key]||0)+n;
}
function parts(s,key,values){
  if(typeof values==='string')return addText(s,key,values);
  if(!Array.isArray(values))return;
  for(const v of values){
    if(!v)continue;
    if(typeof v==='string')addText(s,key,v);
    else if(['input_image','image','image_url','output_image'].includes(v.type))s.images++;
    else if(['input_file','file'].includes(v.type))s.files++;
    else if(['input_audio','audio','output_audio'].includes(v.type))s.audio++;
    else if(typeof v.text==='string')addText(s,key,v.text);
    else s.unknown++;
  }
}
export function item(s,o){
  if(!o)return;
  switch(o.type){
    case 'message':{
      const key={developer:'instructions',system:'instructions',assistant:'assistant',user:'user'}[o.role]||'other';
      parts(s,key,o.content);break;
    }
    case 'reasoning':parts(s,'reason',o.summary);if(o.encrypted_content)s.opaque++;break;
    case 'compaction':if(o.encrypted_content)s.opaque++;parts(s,'summary',o.content);break;
    case 'function_call':case 'custom_tool_call':addText(s,'calls',o.arguments??o.input);break;
    case 'function_call_output':case 'custom_tool_call_output':parts(s,'results',o.output);break;
    case 'additional_tools':if(o.tools)addText(s,'tools',JSON.stringify(o.tools));break;
    default:s.unknown++;
  }
}
const block=1024*1024,limit=64*block;
const emptyHistory=()=>({last:null,changes:[],compaction:null,turn:null,previousTurnUsed:null});
const compactedHeader=/^\{"timestamp":"([^"\n]{8,40})",(?:"ordinal":\d+,)?"type":"compacted","payload":/;
function markCompaction(history,at){
  if(!Number.isFinite(at))return;
  const previous=history.compaction;
  if(previous?.after===null&&Math.abs(at-previous.at)<=1000)return;
  history.compaction={at,before:previous?.after===null?null:history.last?.used??null,after:null};
  if(history.turn){
    history.turn.compacted=true;
    history.turn.used=null;
  }
}
function recordCompactionHeader(history,prefix){
  if(!prefix.includes('"compacted"'))return false;
  const match=compactedHeader.exec(prefix.toString('latin1'));
  if(!match)return false;
  markCompaction(history,Date.parse(match[1]));
  return true;
}
function recordHistory(history,line,id){
  const prefix=line.subarray(0,180);
  if(recordCompactionHeader(history,prefix))return;
  if(!prefix.includes('"event_msg"')||
    (!prefix.includes('"token_count"')&&!prefix.includes('"thread_rolled_back"')&&
      !prefix.includes('"context_compacted"')&&!prefix.includes('"thread_compacted"')&&
      !prefix.includes('"task_started"')&&!prefix.includes('"task_complete"')&&!prefix.includes('"turn_aborted"')))return;
  let record;
  try{record=JSON.parse(line.toString())}catch{return}
  const event=record?.payload,at=Date.parse(record?.timestamp);
  if(record?.type!=='event_msg'||!event||(id&&event.thread_id&&event.thread_id!==id)||!Number.isFinite(at))return;
  if(event.type==='thread_rolled_back'){Object.assign(history,emptyHistory());return}
  const turn=history.turn,turnId=event.turn_id??null;
  if(event.type==='task_started'){
    if(!turn||turn.id!==turnId||turnId===null)history.turn={id:turnId,used:null,compacted:false};
    return;
  }
  if(turn?.id&&turnId&&turn.id!==turnId)return;
  if(event.type==='context_compacted'||event.type==='thread_compacted'){markCompaction(history,at);return}
  if(event.type==='turn_aborted'){history.turn=null;return}
  if(event.type==='task_complete'){
    if(!turn)return;
    const {used,compacted}=turn;
    const delta=used==null||history.previousTurnUsed==null?null:used-history.previousTurnUsed;
    history.changes.push({at,used,delta,compacted});
    if(history.changes.length>4)history.changes.shift();
    history.previousTurnUsed=used;
    history.turn=null;
    return;
  }
  if(event.type!=='token_count')return;
  // A compaction report can have zero input and output but a real total.
  const used=event.info?.last_token_usage?.total_tokens;
  if(!Number.isSafeInteger(used)||used<=0)return;
  if(history.compaction?.after===null)history.compaction.after=used;
  history.last={at,used};
  if(turn)turn.used=used;
}

// The composition scan starts at the latest checkpoint. Read a bounded
// portion immediately before it to recover comparable usage snapshots.
async function readHistoryBefore(fd,offset,history,id){
  let pos=Math.max(0,offset-4*block);
  const buf=Buffer.allocUnsafe(Math.min(256*1024,offset-pos));
  let startsMidLine=false;
  if(pos>0){
    const {bytesRead}=await fd.read(buf,0,1,pos-1);
    startsMidLine=bytesRead!==1||buf[0]!==10;
  }
  const cursor={partial:Buffer.alloc(0),skip:startsMidLine};
  const recordLargeLine=(start,part)=>{
    const prefix=start.length>=180?start.subarray(0,180):Buffer.concat([start,part.subarray(0,180-start.length)]);
    recordCompactionHeader(history,prefix);
  };
  while(pos<offset){
    const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,offset-pos),pos);
    if(!bytesRead)break;
    consumeLines(cursor,buf.subarray(0,bytesRead),64*1024,line=>recordHistory(history,line,id),recordLargeLine);
    pos+=bytesRead;
  }
}
// Find the latest replacement checkpoint without parsing all previous turns.
async function checkpoint(fd,size){
  let following=Buffer.alloc(0);
  for(let end=size;end>0;){
    const start=Math.max(0,end-block),buf=Buffer.alloc(end-start);
    await fd.read(buf,0,buf.length,start);
    const scan=Buffer.concat([buf,following]).toString('latin1');
    const matches=[...scan.matchAll(/(?:^|\n)(\{"timestamp":"[^"\n]{8,40}",(?:"ordinal":\d+,)?"type":"compacted","payload":)/g)];
    for(const m of matches.reverse()){
      const pos=m.index+(m[0].startsWith('\n')?1:0);
      if(pos<buf.length)return start+pos;
    }
    following=buf.subarray(0,192);end=start;
  }
  return 0;
}
export async function scanContent(file,prev,id){
  const fd=await fs.open(file,'r');
  try{
    const version=fileVersion(await fd.stat());
    if(sameVersion(prev?.version,version))return prev;
    const compressed=isCompressedTranscript(file);
    const resume=!compressed&&canResume(prev?.version,version)&&prev.offset<=version.size;
    let offset=resume?prev.offset:compressed?0:await checkpoint(fd,version.size);
    let s=resume?structuredClone(prev.stats):empty();
    const history=s.history??emptyHistory();
    if(!resume&&!compressed&&offset>0)await readHistoryBefore(fd,offset,history,id);
    let cursor=offset,chunks=[],length=0,oversize=false;
    const header=Buffer.allocUnsafe(180);
    const consume=buf=>{
      const n=buf.length;
      for(let at=0;at<n;){
        const nl=buf.subarray(at,n).indexOf(10),end=nl<0?n:at+nl;
        if(length<header.length)buf.copy(header,length,at,Math.min(end,at+header.length-length));
        length+=end-at;
        if(length>limit){oversize=true;chunks=[]}
        else chunks.push(buf.subarray(at,end));
        if(nl<0)break;
        const prefix=header.subarray(0,Math.min(length,header.length));
        if(oversize){s=empty();s.partial=true;recordCompactionHeader(history,prefix)}
        else{
          const line=chunks.length===1?chunks[0]:Buffer.concat(chunks,length);
          recordHistory(history,line,id);
          try{
            if(prefix.includes('"type":"compacted"')){
              const o=JSON.parse(line).payload;s=empty();
              if(Array.isArray(o.replacement_history))for(const r of o.replacement_history)item(s,r);
              else{addText(s,'summary',o.message);s.partial=true}
            }else if(prefix.includes('"type":"response_item"'))item(s,JSON.parse(line).payload);
            else if(prefix.includes('"type":"thread_rolled_back"')){s=empty();s.partial=true}
          }catch{s.partial=true}
        }
        offset=cursor+end+1;at=end+1;chunks=[];length=0;oversize=false;
      }
      cursor+=n;
    };
    if(compressed)await readCompressedTranscript(fd,version.size,consume);
    else while(cursor<version.size){
      const buf=Buffer.allocUnsafe(Math.min(block,version.size-cursor));
      const {bytesRead}=await fd.read(buf,0,buf.length,cursor);if(!bytesRead)break;
      consume(buf.subarray(0,bytesRead));
    }
    return {offset,version,stats:{...s,history}};
  }finally{await fd.close()}
}
if(!isMainThread){
  parentPort.once('message',async({file,prev,id})=>{
    try{parentPort.postMessage(await scanContent(file,prev,id))}
    catch{parentPort.postMessage(null)}
  });
}
// Count on demand, off the UI and polling threads. Keep only aggregate counts.
export class ContentReader{
  cache=new Map();pending=false;
  async get(file,id){
    if(!file)return null;
    const stat=await fs.stat(file).catch(()=>null);if(!stat)return null;
    const version=fileVersion(stat);
    const old=this.cache.get(file);
    const prior=old?.result;
    const usable=prior&&(sameVersion(prior.version,version)||
      (!isCompressedTranscript(file)&&canResume(prior.version,version)));
    const needsFreshScan=!usable&&!sameVersion(old?.checkedVersion,version);
    if(!this.pending&&!sameVersion(prior?.version,version)&&(!old||needsFreshScan||Date.now()-old.checked>10000)){
      this.pending=true;
      const worker=new Worker(new URL('./content.mjs',import.meta.url),{execArgv:[]});
      const record={result:usable?prior:null,checked:Date.now(),checkedVersion:version};this.cache.set(file,record);
      if(this.cache.size>8)this.cache.delete(this.cache.keys().next().value);
      worker.once('message',r=>{if(r)record.result=r});
      worker.once('error',()=>{});worker.once('exit',()=>{this.pending=false});
      worker.postMessage({file,prev:record.result,id});
    }
    return usable?prior.stats:null;
  }
}
