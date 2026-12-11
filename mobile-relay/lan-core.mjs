import {DatabaseSync} from 'node:sqlite';
import {createHash,createPublicKey,randomBytes,verify} from 'node:crypto';
import http from 'node:http';

export const hash=x=>createHash('sha256').update(x).digest('base64url');
const secret=()=>randomBytes(32).toString('base64url');
function need(ok,status=403){if(!ok)throw Object.assign(new Error('Request rejected'),{status});}
export function store(file){
  const db=new DatabaseSync(file); db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS devices(fp TEXT PRIMARY KEY, approved INTEGER NOT NULL, epoch TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ticket(id INTEGER PRIMARY KEY CHECK(id=1),digest TEXT,exp INTEGER);`);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const active=fp=>db.prepare('SELECT epoch FROM devices WHERE fp=? AND approved=1').get(fp)?.epoch;
  return {db,active,issue(expiresAt=Date.now()+120000){const t=secret();run('INSERT OR REPLACE INTO ticket VALUES(1,?,?)',hash(t),expiresAt);return t;},
    pair(t,fp){need(typeof t==='string');db.exec('BEGIN IMMEDIATE');try{
      need(run('DELETE FROM ticket WHERE digest=? AND exp>?',hash(t),Date.now()).changes===1);
      run('INSERT INTO devices VALUES(?,0,?) ON CONFLICT DO NOTHING',fp,secret());db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}},
    confirm(fp){need(run('UPDATE devices SET approved=1 WHERE fp=? AND approved=0',fp).changes===1);},
    revoke(fp){need(run('DELETE FROM devices WHERE fp=?',fp).changes===1);},
    list(){return db.prepare('SELECT * FROM devices').all();}};
}
async function body(req,limit){need(req.headers['content-type']?.split(';')[0]==='application/json',415);
  let n=0;const parts=[];for await(const p of req.iterator({destroyOnReturn:false})){need((n+=p.length)<=limit,413);parts.push(p);}return Buffer.concat(parts);}
export function gateway(state,upstream,credentials,peerAllowed,transport=http,tlsOptions={}){
  const challenges=new Map(),tokens=new Map(),streams=new Map();
  const valid=s=>s && s.epoch && s.exp>Date.now() && state.active(s.fp)===s.epoch;
  const timer=setInterval(()=>{for(const [r,s] of streams)if(!valid(s))r.destroy();
    for(const map of [tokens,challenges])for(const [k,s] of map)if(!valid(s))map.delete(k);
  },500).unref();
  async function handler(req,res){
    const json=(code,obj)=>res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(obj));
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
    try{need(peerAllowed(req.socket.remoteAddress));const route=req.url;
      if(req.method==='POST' && ['/pair','/challenge','/session'].includes(route)){
        let b,key,der;try{b=JSON.parse(await body(req,4096));der=Buffer.from(b.publicKey,'base64');key=createPublicKey({key:der,format:'der',type:'spki'});}catch(e){throw Object.assign(e,{status:e.status||400});}
        need(peerAllowed(req.socket.remoteAddress));
        need(der.toString('base64')===b.publicKey && key.asymmetricKeyType==='ec' && key.asymmetricKeyDetails.namedCurve==='prime256v1' && key.export({format:'der',type:'spki'}).equals(der),400);
        const fp=hash(der);if(route==='/pair'){state.pair(b.ticket,fp);return json(202,{fingerprint:fp});}
        const epoch=state.active(fp);need(epoch);if(route==='/challenge'){const challenge=secret();challenges.set(fp,{fp,epoch,challenge,exp:Date.now()+60000});return json(200,{challenge});}
        const c=challenges.get(fp);need(valid(c)&&b.challenge===c.challenge);challenges.delete(fp);
        need(typeof b.signature==='string' && verify('sha256',Buffer.from(c.challenge),key,Buffer.from(b.signature,'base64')));
        const token=secret(),exp=Date.now()+300000;tokens.set(hash(token),{fp,epoch:c.epoch,exp});return json(200,{token,expiresAt:exp});
      }
      const command=req.method==='POST' && route==='/v1/commands';
      need(command || (req.method==='GET' && /^\/v1\/(?:events|sessions(?:\/[\w-]{1,128})?)$/.test(route)),404);
      const session=tokens.get(hash(/^Bearer ([\w-]{43})$/.exec(req.headers.authorization)?.[1]||''));need(valid(session),401);
      const payload=command?await body(req,512*1024):undefined;need(peerAllowed(req.socket.remoteAddress));need(valid(session),401);
      const headers={Authorization:'Bearer '+credentials[command?'CONTROL_TOKEN':'READ_TOKEN']};if(command)headers['Content-Type']='application/json';
      const proxy=transport.request({...tlsOptions,host:'127.0.0.1',port:upstream,path:route,method:req.method,headers},source=>{
        if(!valid(session)){source.destroy();res.destroy();return;}
        res.writeHead(source.statusCode,{'Content-Type':source.headers['content-type']||'application/json'});
        source.on('error',()=>res.destroy());source.pipe(res);
      });
      streams.set(res,session);res.once('close',()=>{streams.delete(res);proxy.destroy();});
      proxy.once('error',()=>{if(!res.destroyed && !res.headersSent)json(502,{error:'Upstream unavailable'});else res.destroy();});proxy.end(payload);
    }catch(e){if(!res.destroyed)json(e.status||500,{error:'Request rejected'});}
  }
  return {handler,close:()=>clearInterval(timer)};
}
