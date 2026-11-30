import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ContentReader} from './content.mjs';
import {canResume,consumeLines,fileVersion,isCompressedTranscript,readCompressedTranscript,sameVersion} from './transcript.mjs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);

// One sampler per renderer. Tokenize only newly rendered text; discard each
// window immediately after counting, including on navigation or loss of focus.
export class StreamRate {
  sample(s){
    if(!s || s.reset || this.key!==s.key || s.at-this.lastAt>2800 || s.at<this.lastAt){
      this.key=s?.key;this.start=s?.at;this.lastAt=s?.at;this.pending='';this.rate=null;
      return null;
    }
    this.lastAt=s.at;
    this.pending+=s.delta;
    const elapsed=s.at-this.start;
    if(elapsed>=2950){
      const tokens=this.pending?require('./tokenizer.cjs').countTokens(this.pending,{disallowedSpecial:new Set()}):0;
      this.rate=tokens?{tps:tokens*1000/elapsed,tokens,ms:elapsed,live:true}:null;
      this.start=s.at;this.pending='';
    }
    return this.rate;
  }
}

export const threadId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const positive = n => Number.isFinite(n) && n > 0;
const pct = n => Math.max(0,Math.min(100,n));
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
let toolTokenizer;

// Codex Standard credit rate ratios (cached input divided by regular input).
// https://learn.chatgpt.com/docs/pricing#token-rates
const cacheCreditRate=new Map([
  ['gpt-6.2-astra',0.05],['gpt-6.2-sol',0.05],['gpt-6.1-sol',0.05],['gpt-6.1-terra',0.05],
  ['gpt-6-astra',0.1],['gpt-6-sol',0.1],['gpt-6-luna',0.1],
  ['gpt-5.6-sol',0.1],['gpt-5.6-terra',0.1],['gpt-5.6-luna',0.1]
]);
function inputUsage(usage){
  const input=count(usage?.input_tokens),cached=count(usage?.cached_input_tokens);
  return {input,cached:input!=null&&cached!=null&&cached<=input?cached:null};
}
function equivalentInput(input,cached,rate){
  if(input==null||cached==null||(cached>0&&rate==null))return null;
  return input-cached+cached*(rate??0);
}
function trackTurnInput(state,info,inTurn){
  const total=inputUsage(info?.total_token_usage);
  if(total.input==null)return;
  const prior=state.inputWatermark;
  state.inputWatermark={...total,rate:state.cacheRate};
  if(!inTurn)return;
  const last=inputUsage(info?.last_token_usage);
  const fromTotal=prior&&total.input>=prior.input;
  const delta=fromTotal?total.input-prior.input:last.input;
  if(delta==null)return;
  state.turnInput=(state.turnInput??0)+delta;
  if(delta===0)return;
  let cached=fromTotal&&total.cached!=null&&prior.cached!=null?total.cached-prior.cached:null;
  if(cached==null||cached<0||cached>delta)cached=delta===last.input?last.cached:null;
  if(cached==null)state.incompleteCache=true;
  else state.turnCachedInput=(state.turnCachedInput??0)+cached;
  const rate=fromTotal&&delta!==last.input&&prior.rate!==state.cacheRate?undefined:state.cacheRate;
  const estimate=equivalentInput(delta,cached,rate);
  if(estimate==null)state.incompleteEquivalent=true;
  else state.turnEquivalentInput=(state.turnEquivalentInput??0)+estimate;
}

export function contextUsage(info){
  const u=info?.last_token_usage,used=count(u?.total_tokens),max=info?.model_context_window;
  if(used==null||!positive(max))return null;
  const input=count(u.input_tokens),read=count(u.cached_input_tokens),write=count(u.cache_write_input_tokens);
  const output=count(u.output_tokens),reason=count(u.reasoning_output_tokens);
  const validRead=input!=null && read!=null && read<=input;
  const split=validRead && output!=null && reason!=null && output>=reason &&
    info.last_usage_includes_reasoning!==false && used===input+output;
  return {used,max,percent:pct(100*used/max),input,read,write,output,reason,split,
    uncached:validRead?input-read:null,cacheRate:validRead&&input>0?100*read/input:null};
}

// Only return known protocol phrases and numeric codes to the renderer.
// Arbitrary server messages can contain signed URLs, request headers or prompts.
const reasons=[
  [/Responses websocket connection limit reached \(60 minutes\)/i,'连接已满 60 分钟','当前 WebSocket 连接已达到 60 分钟时限。','连接已满 60 分钟，Codex 正在自动重连'],
  [/insufficient_quota|usage_limit_reached|usageLimitExceeded|quota exceeded|quota exhausted|usage limit (?:has been )?reached/i,'额度已用尽','服务报告可用额度已耗尽。请查看额度重置时间。'],
  [/model is at capacity|model is currently at capacity/i,'模型繁忙','所选模型暂时满载。'],
  [/server overloaded|serverOverloaded|service unavailable|\b503\b/i,'服务繁忙','服务端暂时无法接收请求，可稍后再试。'],
  [/rate_limit_exceeded|too many requests|rate limit reached|\b429\b/i,'请求受限','服务端限制了这次请求；可稍后再试。'],
  [/unauthorized|authentication failed|\b401\b/i,'登录验证失败','服务端拒绝了当前凭据，可检查 Codex 登录状态。'],
  [/forbidden|\b403\b/i,'访问被拒绝','服务端拒绝了此请求，请检查当前账号或模型权限。'],
  [/ETIMEDOUT|timed?\s*out|responseStreamTimeout/i,'连接超时','等待响应超过时限。'],
  [/\bECONNREFUSED\b|connection refused/i,'连接被拒绝','建立连接时收到拒绝响应。'],
  [/\b(?:ENOTFOUND|EAI_AGAIN)\b|dns (?:resolution|lookup) failed/i,'域名解析失败','客户端未能解析连接所需的域名。'],
  [/\b50[024]\b|internal server error|internalServerError/i,'服务端错误','服务端处理请求时返回了错误。'],
  [/websocket closed by server before response\.completed|ECONNRESET|connection reset by peer|websocket closed|unexpected eof/i,'连接中断','回复传输提前结束，Codex 没有收到完整响应。'],
  [/stream disconnected before completion|responseStreamDisconnected|httpConnectionFailed|responseStreamConnectionFailed/i,'连接中断','与服务的连接未能建立或维持，具体断点未知。']
];

export function explainFailure(text, phase, at, attempt){
  const msg=String(text||'');
  for(const [pattern,title,summary,retrySummary] of reasons){
    const hit=msg.match(pattern);
    if(hit)return {title,summary:phase==='retry'&&retrySummary?retrySummary:summary,technical:hit[0],phase,at,attempt};
  }
  return {title:'请求异常',summary:'Codex 报告了请求异常，当前记录未标明可确认的原因。',technical:'',phase,at,attempt};
}

export function retryDiagnostic(body,turn,at){
  if(!threadId.test(turn)||typeof body!=='string')return null;
  const marker=body.lastIndexOf('retrying sampling request');
  if(marker<0)return null;
  const part=body.slice(marker);
  const rowTurn=part.match(/\bturn_id="?([0-9a-f-]{36})/i)?.[1];
  if(rowTurn!==turn)return null;
  const count=part.match(/\bretries=(\d+)\s+max_retries=(\d+)/);
  const failure=explainFailure(part.split('sampling_error=').at(-1),'retry',at,count?count[1]+'/'+count[2]:'');
  const delay=part.match(/\bin\s+(\d+(?:\.\d+)?)(ms|s)\)/);
  if(delay)failure.retryAt=at+Math.round(Number(delay[1])*(delay[2]==='s'?1000:1));
  return failure;
}

export function summarizeRecord(state, rec, id) {
  if(rec.type==='turn_context'){
    const p=rec.payload;
    if(state.turn&&p?.turn_id===state.turn)state.cacheRate=cacheCreditRate.get(p.model);
    return;
  }
  if(rec.type==='response_item'){
    const p=rec.payload;
    if(!state.running||!state.turn||!(p?.type==='function_call'||p?.type==='custom_tool_call'))return;
    const meta=p.internal_chat_message_metadata_passthrough;
    const toolId=p.id||p.call_id;
    if(meta?.turn_id!==state.turn||!toolId||p.status==='in_progress'||state.toolIds.has(toolId))return;
    state.toolIds.add(toolId);
    if(!positive(meta.create_time))return;
    const at=Date.parse(rec.timestamp),start=Math.round(meta.create_time*1000);
    const args=p.type==='function_call'?p.arguments:p.input;
    if(typeof args!=='string'||!args||!(at>start)||start<state.startedAt||at<(state.speedAt||0))return;
    state.speedAt=at;
    // Only tokenize the last eligible item in a disk read (also on cold replay).
    state.toolCandidate={args,ms:at-start};
    return;
  }
  if(rec.type!=='event_msg')return;
  const e=rec.payload;
  if(!e || (e.thread_id && e.thread_id!==id))return;
  const at=Date.parse(rec.timestamp)||0;
  switch(e.type){
    case 'task_started':
      if(e.turn_id&&state.turn===e.turn_id)break;
      state.turn=e.turn_id;
      state.turnOutput=null;
      state.turnInput=null;state.turnCachedInput=null;state.turnEquivalentInput=null;
      state.incompleteCache=false;state.incompleteEquivalent=false;state.cacheRate=undefined;
      state.speed=null;
      state.speedAt=0;state.toolCandidate=null;state.toolIds=new Set();
      state.finishedItem=null;
      state.ttft=null;
      state.ttftSource=null;state.sentAt=null;state.firstTextSeen=false;
      state.running=true;
      state.hasAgents=false;state.endedAt=null;
      state.startedAt=at;state.progressAt=0;state.failure=null;
      break;
    case 'stream_error':
    case 'error': {
      if(state.turn && e.turn_id && state.turn!==e.turn_id)return;
      const info=e.codex_error_info??e.codexErrorInfo;
      const retry=e.will_retry??e.willRetry??(e.type==='stream_error');
      state.failure=explainFailure([e.message,e.additional_details??e.additionalDetails,JSON.stringify(info)].join(' '),retry===true?'retry':'failed',at);
      break;
    }
    case 'model_rerouted':
      if(state.turn&&(!e.turn_id||e.turn_id===state.turn))state.cacheRate=cacheCreditRate.get(e.to_model??e.toModel);
      break;
    case 'task_complete':
      if(state.turn && e.turn_id && state.turn!==e.turn_id)return;
      state.running=false;
      state.endedAt=at;
      if(state.failure?.phase==='retry'||(state.failure?.at&&state.progressAt>state.failure.at))state.failure=null;
      if(state.ttft==null&&positive(e.time_to_first_token_ms)){
        state.ttft=e.time_to_first_token_ms;state.ttftSource='official';
      }
      break;
    case 'turn_aborted':
      if(!state.turn||!e.turn_id||state.turn===e.turn_id){state.running=false;state.endedAt=at;state.failure=null}
      break;
    case 'item_completed': {
      if(state.turn&&e.turn_id&&e.turn_id!==state.turn)return;
      if(e.item?.type==='SubAgentActivity'&&threadId.test(e.item.agent_thread_id)){
        state.hasAgents=true;return;
      }
      if(e.item?.type==='UserMessage'){
        if(state.turn&&state.running&&!state.sentAt&&!state.firstTextSeen&&positive(e.started_at_ms))state.sentAt=e.started_at_ms;
        return;
      }
      const summary=e.item?.type==='Reasoning';
      if(!summary&&e.item?.type!=='AgentMessage')return;
      const hasText=summary?e.item.summary_text?.some?.(text=>typeof text==='string'&&text.trim()):
        positive(e.content_token_count)||e.item.content?.some?.(p=>typeof p?.text==='string'&&p.text.trim());
      if(hasText&&!state.firstTextSeen&&positive(state.sentAt)&&e.started_at_ms>=state.sentAt&&e.started_at_ms<=e.completed_at_ms){
        state.firstTextSeen=true;
        state.ttft=e.started_at_ms-state.sentAt;state.ttftSource=summary?'summary':'message';
      }
      if(summary)return;
      state.progressAt=Math.max(state.progressAt||0,at);
      state.finishedItem=e.item.id??null;
      if(state.failure?.phase==='retry')state.failure=null;
      if(at<(state.speedAt||0))return;
      state.speedAt=at;state.toolCandidate=null;
      const ms=e.completed_at_ms-e.started_at_ms;
      state.speed=positive(e.started_at_ms)&&positive(ms)&&positive(e.content_token_count)
        ? {tokens:e.content_token_count,ms,tps:1000*e.content_token_count/ms}:null;
      break;
    }
    case 'token_count': {
      if(e.turn_id&&state.turn&&e.turn_id!==state.turn)return;
      const inTurn=!!state.turn&&(state.running||e.turn_id===state.turn);
      trackTurnInput(state,e.info,inTurn);
      const total=count(e.info?.total_token_usage?.output_tokens);
      const last=count(e.info?.last_token_usage?.output_tokens);
      if(total!=null){
        const prior=state.outputWatermark;
        const delta=prior!=null&&total>=prior?total-prior:last;
        if(inTurn&&delta!=null){
          state.turnOutput=(state.turnOutput??0)+delta;
        }
        state.outputWatermark=total;
      }
      const context=contextUsage(e.info);
      if(context)state.context=context;
      const q=e.rate_limits;
      if(q&&(!q.limit_id||q.limit_id==='codex')){
        const windows=[q.primary,q.secondary].filter(w=>Number.isFinite(w?.used_percent)).map(w=>({
          minutes:w.window_minutes,remaining:pct(100-w.used_percent),reset:w.resets_at*1000
        }));
        if(windows.length||q.credits)state.quota={plan:q.plan_type,windows,credits:q.credits,at:Date.parse(rec.timestamp),source:'当前聊天记录'};
      }
      break;
    }
  }
}

export function quotaView(sample, now=Date.now()){
  const plan=String(sample?.plan||'').toLowerCase();
  const windows=(sample?.windows||[]).filter(w=>
    Number.isFinite(w.remaining) && (w.minutes===10080 || (w.minutes===300 && /^plus(?:$|[_ -])/.test(plan)))
  ).map(w=>({...w,remaining:positive(w.reset)&&w.reset<=now?null:pct(w.remaining)}))
   .sort((a,b)=>a.minutes-b.minutes);
  const c=sample?.credits,raw=c?.balance,has=c?.has_credits??c?.hasCredits;
  const printable=(typeof raw==='string'&&raw.trim()!==''&&raw.length<=64)||Number.isFinite(raw);
  const unit=typeof c?.unit==='string'?c.unit.trim():'';
  const balance=printable && (has===true || (has==null&&Number(raw)>0)) && c?.unlimited!==true
    ? [String(raw),unit].filter(Boolean).join(' '):null;
  return {plan,windows,balance,at:sample?.at??null,source:sample?.source??null};
}

// Ignore huge image/tool records without ever retaining their contents.
const CHUNK=256*1024, MAX_LINE=512*1024, TAIL=3*1024*1024;
// A tool result can push the beginning of the active turn out of the tail.
// On cold reads find its boundary and the preceding usage snapshot. Inspect
// compact JSONL headers only; giant attachment lines are skipped by consume.
async function initialOffset(fd,size,findIndexedStart){
  if(size<=TAIL)return 0;
  const normal=size-TAIL;
  let turnStart=null,next=Buffer.alloc(0);
  for(let end=size;end>0;){
    const start=Math.max(0,end-CHUNK),left=Math.max(0,start-1);
    const block=Buffer.alloc(end-left);
    if((await fd.read(block,0,block.length,left)).bytesRead!==block.length)return 0;
    const bytes=Buffer.concat([block,next]);
    // One preceding byte and 256 following bytes cover straddling headers.
    const headers=bytes.toString('latin1').matchAll(/(?:^|\n)(\{"timestamp":"[^"\n]{8,40}",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"(task_started|token_count)")/g);
    for(const match of [...headers].reverse()){
      const pos=match.index+(match[0][0]==='\n'?1:0);
      const absolute=left+pos;
      if(absolute<start||absolute>=end)continue;
      if(turnStart==null){
        if(match[2]==='task_started')turnStart=absolute;
      }else if(match[2]==='token_count'&&!bytes.toString('latin1',pos,pos+256).includes('"info":null')){
        return Math.min(normal,absolute);
      }
    }
    // Short turns usually have a start in the first chunk. Avoid a database
    // lookup for those; skip the backscan only when the current turn is large.
    if(end===size&&turnStart==null&&findIndexedStart){
      const indexed=await findIndexedStart();
      if(indexed!=null&&indexed<start){turnStart=indexed;end=indexed;continue}
    }
    next=block.subarray(start-left,start-left+256);end=start;
  }
  return turnStart==null?normal:Math.min(normal,turnStart);
}
function consume(entry,buffer,id){
  consumeLines(entry,buffer,MAX_LINE,line=>{
    const header=line.subarray(0,180);
    if(line.includes('"event_msg"')||header.includes('"response_item"')||header.includes('"turn_context"')){
      try{summarizeRecord(entry.state,JSON.parse(line.toString()),id)}catch{}
    }
  });
}

export class LocalMetrics {
  constructor(home,appData){
    this.home=path.resolve(home);
    this.appData=appData;
    this.entries=new Map();
    this.content=new ContentReader();
  }
  async historyDatabase(){
    if(!this.historyFile){
      const files=(await fs.readdir(this.home)).filter(n=>/^thread_history_\d+\.sqlite$/.test(n));
      this.historyFile=files.sort((a,b)=>parseInt(b.slice(15))-parseInt(a.slice(15)))[0];
    }
    if(!this.historyFile)return null;
    return new DatabaseSync(path.join(this.home,this.historyFile),{readOnly:true,timeout:100});
  }
  async indexedTurnStart(id,fd,size){
    let row;
    try{
      const db=await this.historyDatabase();
      if(!db)return null;
      try{row=db.prepare(`SELECT turn_id,rollout_byte_offset AS offset FROM thread_turns
        WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`).get(id)}finally{db.close()}
    }catch{this.historyFile=null;return null}
    const offset=row?.offset;
    if(!Number.isSafeInteger(offset)||offset<0||offset>=size||!threadId.test(row.turn_id))return null;
    // The history index can refer to another segment. Verify the boundary
    // against the file we actually opened before using it to skip bytes.
    const start=Math.max(0,offset-1),first=offset-start;
    const buf=Buffer.alloc(Math.min(4096,size-start));
    const {bytesRead}=await fd.read(buf,0,buf.length,start);
    if(first&&buf[0]!==10)return null;
    const nl=buf.subarray(0,bytesRead).indexOf(10,first);
    if(nl<0)return null;
    try{
      const rec=JSON.parse(buf.toString('utf8',first,nl)),event=rec.payload;
      if(rec.type==='event_msg'&&event?.type==='task_started'&&event.turn_id===row.turn_id&&
        (!event.thread_id||event.thread_id===id))return offset;
    }catch{}
    return null;
  }
  // Read only complete usage rows within the child's indexed turn boundaries.
  // The file can contain a copy of its parent's history. Check all three IDs.
  async childUsage(row,root,cache){
    const child=row.thread_id,turn=row.turn_id;
    let cursor=cache.get(turn);
    if(cursor?.done&&row.rollout_end_byte_offset===cursor.offset)return cursor;
    const file=await this.logPath(child);
    if(!file)return cursor;
    const fd=await fs.open(file,'r');
    try{
      const version=fileVersion(await fd.stat()),compressed=isCompressedTranscript(file);
      const indexedEnd=row.rollout_end_byte_offset??Infinity;
      if(compressed&&cursor?.file===file&&sameVersion(cursor.version,version)&&cursor.indexedEnd===indexedEnd)return cursor;
      if(compressed||cursor?.file!==file||!canResume(cursor.version,version)||indexedEnd<cursor.offset){
        cursor={file,offset:row.rollout_byte_offset,tokens:0,at:0,input:null,cached:null,
          partial:Buffer.alloc(0),skip:false};
      }
      const collect=buf=>consumeLines(cursor,buf,16384,line=>{
        const header=line.subarray(0,160);
        const rerouteHeader=header.includes('"event_msg"')&&header.includes('"model_rerouted"');
        if(!header.includes('"token_usage_record"')&&!header.includes('"turn_context"')&&!rerouteHeader)return;
        let r;try{r=JSON.parse(line.toString())}catch{}
        const p=r?.payload;
        if(p?.turn_id!==turn||(p.root_turn_id&&p.root_turn_id!==root)||(p.thread_id&&p.thread_id!==child))return;
        const rerouted=r.type==='event_msg'&&p.type==='model_rerouted';
        if(r.type==='turn_context'||rerouted){
          const rate=cacheCreditRate.get(rerouted?(p.to_model??p.toModel):p.model);
          if(cursor.modelSeen&&cursor.rate!==rate)cursor.mixedRates=true;
          cursor.rate=rate;cursor.modelSeen=true;
          return;
        }
        if(r.type!=='token_usage_record'||p.thread_id!==child||p.root_turn_id!==root)return;
        const {input,cached}=inputUsage(p.turn_token_usage);
        if(input!=null&&(cursor.input==null||input>cursor.input||(input===cursor.input&&cached!=null))){
          cursor.input=input;cursor.cached=cached;
        }
        const output=count(p.turn_token_usage?.output_tokens);
        if(output!=null){
          cursor.tokens=Math.max(cursor.tokens,output);
          cursor.at=Math.max(cursor.at,Date.parse(r.timestamp)||0);
        }
      });
      if(compressed){
        // Index offsets refer to decoded JSONL bytes, not to the archive.
        let decoded=0;
        await readCompressedTranscript(fd,version.size,buf=>{
          const start=Math.max(cursor.offset,decoded),end=Math.min(indexedEnd,decoded+buf.length);
          if(start<end){collect(buf.subarray(start-decoded,end-decoded));cursor.offset=end}
          decoded+=buf.length;
        });
      }else{
        const end=Math.min(version.size,indexedEnd);
        if(end>cursor.offset){
          const buf=Buffer.allocUnsafe(Math.min(65536,end-cursor.offset));
          while(cursor.offset<end){
            const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,end-cursor.offset),cursor.offset);
            if(!bytesRead)break;
            collect(buf.subarray(0,bytesRead));
            cursor.offset+=bytesRead;
          }
        }
      }
      cursor.version=version;
      cursor.indexedEnd=indexedEnd;
      cursor.done=cursor.offset===indexedEnd&&!cursor.partial.length&&!cursor.skip;
      cache.set(turn,cursor);
      return cursor;
    }finally{await fd.close()}
  }
  async agentTotals(id,s,entry){
    if(!s.hasAgents||!threadId.test(s.turn)||!entry)return null;
    if(entry.family?.turn!==s.turn)entry.family={turn:s.turn,cache:new Map(),next:0};
    const family=entry.family,now=Date.now();
    if(now<family.next)return family.value;
    family.next=now+3000;
    try{
      const db=await this.historyDatabase();
      if(!db)return null;
      let rows;
      try{rows=db.prepare('SELECT thread_id,turn_id,rollout_byte_offset,rollout_end_byte_offset FROM thread_turns WHERE root_turn_id=? AND thread_id<>? AND rollout_byte_offset IS NOT NULL').all(s.turn,id)}finally{db.close()}
      let tokens=0,latest=0,ongoing=false;
      let input=0,cached=0,equivalent=0,anyInput=false,missingInput=false,missingCache=false,missingModel=false;
      const children=new Set();
      for(const row of rows){
        if(!threadId.test(row.thread_id)||!threadId.test(row.turn_id)||row.rollout_byte_offset<0)continue;
        let sample;
        try{sample=await this.childUsage(row,s.turn,family.cache)}catch{sample=family.cache.get(row.turn_id)}
        if(!sample)continue;
        if(sample.at){
          children.add(row.thread_id);tokens+=sample.tokens;latest=Math.max(latest,sample.at);
          if(row.rollout_end_byte_offset==null)ongoing=true;
        }
        if(sample.input==null){if(sample.at)missingInput=true;continue}
        anyInput=true;input+=sample.input;
        if(sample.cached==null){missingCache=true;continue}
        cached+=sample.cached;
        const estimate=equivalentInput(sample.input,sample.cached,sample.mixedRates?undefined:sample.rate);
        if(estimate==null)missingModel=true;
        else equivalent+=estimate;
      }
      family.value=children.size||anyInput?{children:children.size,tokens,
        end:s.running||ongoing?now:Math.max(s.endedAt||0,latest),
        input:anyInput?input:null,cached:missingCache?null:cached,equivalent:missingCache||missingModel?null:equivalent,missingInput}:null;
    }catch{this.historyFile=null}
    return family.value;
  }
  async logPath(id){
    const names=(await fs.readdir(this.home)).filter(n=>/^state_\d+\.sqlite$/.test(n))
      .sort((a,b)=>parseInt(b.slice(6))-parseInt(a.slice(6)));
    if(!names.length)return null;
    const db=new DatabaseSync(path.join(this.home,names[0]),{readOnly:true,timeout:500});
    let row;
    try{row=db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(id)}finally{db.close()}
    if(!row?.rollout_path)return null;
    const plain=row.rollout_path.replace(/\.jsonl\.zst$/i,'.jsonl');
    if(!/\.jsonl$/i.test(plain))return null;
    const home=await fs.realpath(this.home);
    for(const candidate of [plain,plain+'.zst']){
      try{
        const compressed=isCompressedTranscript(candidate);
        if(compressed&&!(await fs.lstat(candidate)).isFile())continue;
        const file=await fs.realpath(candidate);
        const rel=path.relative(home,file);
        if(!/^(sessions|archived_sessions)[\\/]/i.test(rel))continue;
        const basename=path.basename(file).toLowerCase(),suffix=compressed?'.jsonl.zst':'.jsonl';
        if(!basename.endsWith(suffix))continue;
        const [stem,segment,...extra]=basename.slice(0,-suffix.length).split('_');
        if(!stem.endsWith('-'+id.toLowerCase())||extra.length||(segment!==undefined&&!threadId.test(segment)))continue;
        return file;
      }catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error}
    }
    return null;
  }
  async session(id){
    if(!threadId.test(id))return {};
    let entry=this.entries.get(id);
    if(!entry||Date.now()>=entry.nextPathCheck){
      const file=await this.logPath(id);
      if(!file){this.entries.delete(id);return {}}
      if(file!==entry?.file){
        if(!entry&&this.entries.size>=12)this.entries.delete(this.entries.keys().next().value);
        entry={file,offset:0,partial:Buffer.alloc(0),skip:false,state:{}};
        this.entries.set(id,entry);
      }
      entry.nextPathCheck=Date.now()+5000;
    }
    const fd=await fs.open(entry.file,'r');
    try{
      const version=fileVersion(await fd.stat()),size=version.size;
      const compressed=isCompressedTranscript(entry.file);
      const unchanged=sameVersion(entry.version,version);
      if(compressed&&unchanged&&(!entry.retryReadAt||Date.now()<entry.retryReadAt))return entry.state;
      if(compressed||!canResume(entry.version,version)||entry.offset>size){
        entry={file:entry.file,nextPathCheck:entry.nextPathCheck,offset:0,partial:Buffer.alloc(0),skip:false,state:{}};
        this.entries.set(id,entry);
      }
      if(compressed){
        try{await readCompressedTranscript(fd,size,buf=>consume(entry,buf,id))}
        catch{
          entry.state={};entry.partial=Buffer.alloc(0);entry.skip=false;
          entry.version=version;entry.retryReadAt=Date.now()+30000;
          return entry.state;
        }
      }else{
        if(!entry.version){
          entry.offset=await initialOffset(fd,size,()=>this.indexedTurnStart(id,fd,size));
          const preceding=Buffer.alloc(1);
          if(entry.offset>0)await fd.read(preceding,0,1,entry.offset-1);
          entry.skip=entry.offset>0&&preceding[0]!==10;
        }
        if(entry.offset<size){
          const buf=Buffer.allocUnsafe(Math.min(CHUNK,size-entry.offset));
          while(entry.offset<size){
            const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,size-entry.offset),entry.offset);
            if(!bytesRead)break;
            consume(entry,buf.subarray(0,bytesRead),id);entry.offset+=bytesRead;
          }
        }
      }
      entry.version=version;
      const pending=entry.state.toolCandidate;
      if(pending){
        entry.state.toolCandidate=null;
        toolTokenizer??=require('./tokenizer.cjs');
        const tokens=toolTokenizer.countTokens(pending.args,{disallowedSpecial:new Set()});
        entry.state.speed={kind:'tool',tokens,ms:pending.ms,tps:tokens*1000/pending.ms};
      }
      return entry.state;
    }finally{await fd.close()}
  }
  async snapshot(){
    if(Date.now()<(this.nextSnapshot||0))return this.snapshotValue;
    this.nextSnapshot=Date.now()+5000;
    this.snapshotValue=null;
    try{
      const key=createHash('sha256').update(await fs.realpath(this.home)).digest('hex').slice(0,20);
      const raw=JSON.parse(await fs.readFile(path.join(this.appData,'Codex DragonGirl','snapshots.json'),'utf8'));
      const r=raw.readings?.[key],q=r?.quota,b=q?.buckets?.find(b=>b.id==='codex');
      if((b?.windows?.length||b?.credits) && positive(q.capturedAt))
        this.snapshotValue={at:q.capturedAt,plan:r.account?.planType||b.plan,source:'龙娘额度快照',
          credits:b.credits,windows:(b.windows||[]).map(w=>({minutes:w.minutes,remaining:w.remaining,reset:w.resetsAt}))};
    }catch{}
    return this.snapshotValue;
  }
  async read(id,wantContent=false){
    let s={};
    try{s=await this.session(id)}catch{this.entries.delete(id)}
    const snapshot=await this.snapshot();
    const q=snapshot&&(!s.quota||snapshot.at>=s.quota.at)?snapshot:s.quota;
    const retry=s.running&&s.turn?await this.retry(id,s):null;
    const entry=this.entries.get(id);
    const pending=entry?.toolStart;
    const waiting=s.running&&pending&&entry.checkedTurn===s.turn&&!s.toolIds?.has(pending.id)&&pending.at>(s.progressAt||0)&&!retry&&!s.failure;
    let speed=s.speed??null;
    if(waiting)speed={kind:'toolPending',ms:3000*Math.floor(Math.max(0,Date.now()-pending.at)/3000)};
    // Keep rapid calls from flickering; text sampling has its own 3-second clock.
    if(entry&&s.running&&(waiting||speed?.kind==='tool')){
      const now=Date.now();
      if(entry.speedTurn!==s.turn||now>=entry.nextSpeed||!entry.toolDisplay){
        entry.speedTurn=s.turn;entry.nextSpeed=now+3000;entry.toolDisplay=speed;
      }
      speed=entry.toolDisplay;
    }else if(entry)entry.toolDisplay=null;
    const failure=s.failure && (!retry||s.failure.at>=retry.at||s.failure.phase==='failed')?s.failure:retry;
    const composition=wantContent?await this.content.get(this.entries.get(id)?.file):null;
    const agents=await this.agentTotals(id,s,entry);
    const ownInput=s.turnInput??null,agentInput=agents?.input??null;
    const turnInput=ownInput==null&&agentInput==null?null:(ownInput??0)+(agentInput??0);
    const partialInput=agents?.missingInput||(agentInput!=null&&ownInput==null);
    const turnCachedInput=turnInput==null||partialInput||s.incompleteCache||(agents&&agents.cached==null)?null:
      (s.turnCachedInput??0)+(agents?.cached??0);
    const turnEquivalentInput=turnCachedInput==null||s.incompleteEquivalent||(agents&&agents.equivalent==null)?null:
      (s.turnEquivalentInput??0)+(agents?.equivalent??0);
    let inputWarning=null;
    if(partialInput)inputWarning='本轮有请求缺少输入记录，累计输入只含已记录部分。';
    else if(turnInput==null&&s.turnOutput>0)inputWarning='本轮日志没有输入用量记录。';
    else if(turnInput>0&&turnEquivalentInput==null)inputWarning=turnCachedInput==null?
      '本轮缺少部分缓存记录，无法完整折算输入。':'本轮有模型无法确认或没有已知的缓存费率，无法完整折算输入。';
    const ownOutput=s.turnOutput??null;
    const turnOutput=agents?.children?(ownOutput??0)+agents.tokens:ownOutput;
    if(agents?.children&&agents.end>s.startedAt){
      const ms=agents.end-s.startedAt;
      speed={kind:'family',tokens:turnOutput,ms,tps:1000*turnOutput/ms};
    }
    return {speed,turn:s.turn??null,turnInput,turnCachedInput,turnEquivalentInput,inputWarning,turnOutput,ownOutput,agentOutput:agents?.children?agents.tokens:null,agentCount:agents?.children??0,sentAt:s.sentAt??null,finishedItem:s.finishedItem??null,ttft:s.ttft??null,ttftSource:s.ttftSource??null,running:s.running===true,context:s.context??null,composition,quota:quotaView(q),failure};
  }
  async retry(id,s){
    const entry=this.entries.get(id);
    if(!entry||!s.startedAt)return null;
    if(entry.checkedTurn!==s.turn||!(Date.now()<entry.nextCheck)){
      if(entry.checkedTurn!==s.turn){entry.retry=null;entry.toolStart=null;entry.lastLogId=0}
      entry.checkedTurn=s.turn;entry.nextCheck=Date.now()+3000;
      try{
        if(!this.logsFile){
          const files=(await fs.readdir(this.home)).filter(n=>/^logs_\d+\.sqlite$/.test(n));
          this.logsFile=files.sort((a,b)=>parseInt(b.slice(5))-parseInt(a.slice(5)))[0];
        }
        if(!this.logsFile)return null;
        const db=new DatabaseSync(path.join(this.home,this.logsFile),{readOnly:true,timeout:150});
        try{
          const high=db.prepare('SELECT max(id) AS n FROM logs').get().n||0;
          if(high<(entry.lastLogId||0)){entry.lastLogId=0;entry.toolStart=null}
          if(high!==(entry.lastLogId||0)){
            const stream=db.prepare(`SELECT ts,ts_nanos,substr(feedback_log_body,-256) AS tail FROM logs
              WHERE thread_id=? AND ts BETWEEN ? AND ? AND id>? AND id<=? AND target='codex_core::stream_events_utils'
              AND instr(feedback_log_body,?)>0 ORDER BY id DESC LIMIT 1`).get(id,Math.floor(s.startedAt/1000),Math.floor(Date.now()/1000),entry.lastLogId||0,high,'turn_id='+s.turn);
            if(stream){
              const added=stream.tail.match(/\}: Output item item_type="(?:custom_tool_call|function_call)" item_id="([^"]{1,160})"\s*$/);
              entry.toolStart=added?{id:added[1],at:stream.ts*1000+Math.floor(stream.ts_nanos/1e6)}:null;
            }
            const rows=db.prepare(`SELECT ts,ts_nanos,feedback_log_body AS body FROM logs
              WHERE thread_id=? AND ts BETWEEN ? AND ? AND id>? AND id<=? AND target='codex_core::responses_retry'
              ORDER BY ts DESC,ts_nanos DESC LIMIT 12`).iterate(id,Math.floor(s.startedAt/1000),Math.floor(Date.now()/1000),entry.lastLogId||0,high);
            for(const row of rows){
            const at=row.ts*1000+Math.floor(row.ts_nanos/1e6);
            const candidate=retryDiagnostic(row.body,s.turn,at);
            if(candidate){entry.retry=candidate;break}
            }
            entry.lastLogId=high;
          }
        }finally{db.close()}
      }catch{this.logsFile=null;entry.toolStart=null}
    }
    return entry.retry && entry.retry.at>(s.progressAt||0)?entry.retry:null;
  }
}
