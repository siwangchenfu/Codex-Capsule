import zlib from 'node:zlib';
import {pipeline} from 'node:stream/promises';

export const isCompressedTranscript=file=>/\.jsonl\.zst$/i.test(file);

export function fileVersion(stat){
  const {dev,ino,size,mtimeMs,ctimeMs}=stat;
  return {dev,ino,size,mtimeMs,ctimeMs};
}

export function sameVersion(before,now){
  return !!before&&before.dev===now.dev&&before.ino===now.ino&&before.size===now.size&&
    before.mtimeMs===now.mtimeMs&&before.ctimeMs===now.ctimeMs;
}

export function canResume(before,now){
  return !!before&&before.dev===now.dev&&before.ino===now.ino&&
    (before.size<now.size||sameVersion(before,now));
}

// Stream every frame. Keep the decoder window and each parser's line buffer
// bounded independently of the archive's total size.
export async function readCompressedTranscript(fd,size,consume){
  if(!zlib.createZstdDecompress)throw Error('Compressed Codex logs require Node.js with Zstandard support.');
  if(!size)throw Error('Empty compressed Codex log.');
  const decoder=zlib.createZstdDecompress({params:{[zlib.constants.ZSTD_d_windowLogMax]:26}});
  await pipeline(fd.createReadStream({autoClose:false,end:size-1}),decoder,async source=>{
    for await(const bytes of source)consume(bytes);
  });
}

// Copy only a trailing record that must survive the next read. Completed
// records can be passed directly as views into the current chunk.
export function consumeLines(cursor,buffer,maxLine,accept,acceptOversize){
  let pos=0;
  while(pos<buffer.length){
    const nl=buffer.indexOf(10,pos),end=nl<0?buffer.length:nl;
    if(!cursor.skip){
      const part=buffer.subarray(pos,end);
      if(cursor.partial.length+part.length>maxLine){
        acceptOversize?.(cursor.partial,part);
        cursor.skip=true;
        cursor.partial=Buffer.alloc(0);
      }else{
        const line=cursor.partial.length?Buffer.concat([cursor.partial,part]):part;
        if(nl<0)cursor.partial=cursor.partial.length?line:Buffer.from(line);
        else accept(line);
      }
    }
    if(nl<0)break;
    cursor.partial=Buffer.alloc(0);
    cursor.skip=false;
    pos=nl+1;
  }
}
