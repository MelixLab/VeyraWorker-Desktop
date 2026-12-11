import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { createRelay } from '../../mobile-relay/server.mjs';
import { SessionStore } from '../agent/session-store.js';
import { createMobilePublisher } from './mobile-publisher.js';

// Build an actual one-pixel grayscale raster, without contacting a provider.
function pixel(value: number) {
  function chunk(type: string, data: Buffer) {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length); bytes.write(type, 4); data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.from('00000001000000010800000000','hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0,value]))), chunk('IEND',Buffer.alloc(0))]).toString('base64');
}

it('mirrors a persisted generated image and a live tool completion to an HTTP/SSE detail reader', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mobile-images-'));
  const store = await SessionStore.create(path.join(dir,'desktop.jsonl'), dir);
  const readToken = 'r'.repeat(40), publishToken = 'p'.repeat(40);
  const relay = createRelay({dataDir:':memory:', readToken, publishToken});
  await new Promise<void>(r => relay.listen(0,'127.0.0.1',r));
  const base = `http://127.0.0.1:${(relay.address() as import('node:net').AddressInfo).port}`;
  const publisher = createMobilePublisher(dir, base, publishToken, true)!;
  const stop = new AbortController();
  const options = {headers:{authorization:`Bearer ${readToken}`}, signal:AbortSignal.any([stop.signal,AbortSignal.timeout(8000)])};
  const tool = (value: number, name = 'generate_image') => store.appendMessage({role:'tool', name, tool_call_id:'call', content:'PRIVATE path/token', images:[{mimeType:'image/png', data:pixel(value)}]});
  try {
    const sse = await fetch(base+'/v1/events',options);
    expect(sse.status).toBe(200);
    const stream = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
    async function changedDetail() {
      let frame = '';
      while (!frame.includes(`event: change\ndata: ${JSON.stringify({id:store.id})}\n\n`)) {
        const {done,value} = await stream.read(); expect(done).toBe(false); frame += value;
      }
      const detail = await fetch(`${base}/v1/sessions/${store.id}`,options);
      expect(detail.status).toBe(200); return (await detail.json()).messages;
    }
    await store.appendMessage({role:'user', content:'Draw a pixel'});
    await tool(70,'read_file'); await tool(100); await store.flush();
    await publisher.backfill();
    const imageMessage = (v:number) => ({role:'assistant',text:'Generated image (original on desktop).',images:[`data:image/png;base64,${pixel(v)}`]});
    const history = [{role:'user',text:'Draw a pixel'}, imageMessage(100)];
    expect(await changedDetail()).toEqual(history);
    await tool(200);
    publisher.observe(store,{type:'tool_finished',sessionId:store.id,callId:'call',ok:true});
    expect(await changedDetail()).toEqual([...history,imageMessage(200)]);
  } finally {
    stop.abort(); publisher.close(); relay.closeAllConnections(); await new Promise<void>(r => relay.close(r));
    await store.close(); await rm(dir,{recursive:true,force:true});
  }
}, 12000);
