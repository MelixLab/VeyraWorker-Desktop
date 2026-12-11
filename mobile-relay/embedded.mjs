import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomBytes, X509Certificate, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import https from 'node:https';
import forge from 'node-forge';
import { createRelay } from './server.mjs';
import { gateway, hash, store } from './lan-core.mjs';

const profileScript = fileURLToPath(new URL('./lan-profile.ps1', import.meta.url));
async function lanProfile(index) {
  const selection=index===undefined ? [] : ['-SelectedIndex',String(index)];
  const {stdout} = await promisify(execFile)('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',profileScript,...selection], {timeout:10000, windowsHide:true});
  return JSON.parse(stdout.trim());
}
const secret = () => randomBytes(32).toString('base64url');
const numeric = ip => ip.split('.').reduce((v,s) => (v << 8) | Number(s), 0);
const privateIp = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
function tlsIdentity(dir, ip) {
  const file = path.join(dir, 'identity.pem');
  let key;
  try { key = readFileSync(file,'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    key = generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
    writeFileSync(file,key,{flag:'wx',mode:0o600});
  }
  const privateKey = forge.pki.privateKeyFromPem(key);
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = forge.pki.setRsaPublicKey(privateKey.n,privateKey.e);
  leaf.serialNumber = '01'+randomBytes(16).toString('hex');
  leaf.validity.notBefore = new Date(Date.now()-300000);
  leaf.validity.notAfter = new Date(Date.now()+30*86400000);
  const name = [{name:'commonName',value:ip}];
  leaf.setSubject(name); leaf.setIssuer(name);
  leaf.setExtensions([{name:'basicConstraints',critical:true,cA:false},{name:'extKeyUsage',serverAuth:true},{name:'subjectAltName',altNames:[{type:7,ip}]}]);
  leaf.sign(privateKey,forge.md.sha256.create());
  return {key,cert:forge.pki.certificateToPem(leaf)};
}
function listen(server, port, host) {
  return new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(port,host,()=>{server.off('error',reject);resolve();});
  });
}
function closeServer(server) {
  return new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
}

function validProfile(p) {
  return p && isIPv4(p.ip) && privateIp(p.ip) && typeof p.guid==='string' && p.guid.length>0 &&
    Number.isInteger(p.prefix) && p.prefix>=8 && p.prefix<=32 && Number.isInteger(p.index) && p.index>0;
}

// Probe serially. A failed read suspends access until a positive match; a
// successful read proving a change permanently invalidates this listener.
export function watchProfile(selected, probe, suspend, changed, interval=2000) {
  let stopped=false, reason, timer;
  const schedule=()=>{timer=setTimeout(check,interval).unref();};
  async function check(){
    let p;
    try { p=await probe(selected.index); } catch { /* unknown, not changed */ }
    if(stopped)return;
    if(p?.changed===true || (validProfile(p) && ['ip','prefix','index','guid'].some(k=>p[k]!==selected[k]))) {
      reason='LAN_INTERFACE_CHANGED'; suspend(); changed(reason); return;
    }
    if(validProfile(p)) reason=undefined;
    else if(!reason){reason='LAN_PROFILE_UNAVAILABLE'; suspend();}
    schedule();
  }
  schedule();
  return {reason:()=>reason,stop(){stopped=true;clearTimeout(timer);}};
}

// No side processes beyond the bounded, read-only Windows adapter query. Never
// forward a phone request to the sidecar. Only the scoped gateway faces the LAN.
export async function startEmbedded(dir, onProfileChange, profile=lanProfile) {
  let selected;
  try { selected=await profile(); } catch { /* no verified initial profile */ }
  if(!validProfile(selected)) throw Object.assign(Error('LAN profile unavailable'),{code:'LAN_PROFILE_UNAVAILABLE'});
  const {ip,prefix} = selected;
  const mask = -1 << (32-prefix);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const identity=tlsIdentity(dir,ip);
  const pin=hash(new X509Certificate(identity.cert).publicKey.export({type:'spki',format:'der'}));
  const credentials={READ_TOKEN:secret(),CONTROL_TOKEN:secret(),PUBLISH_TOKEN:secret()};
  const state=store(path.join(dir,'devices.sqlite'));
  let relay,lan,g,watch,closed=false;
  async function close() {
    if(closed) return;
    closed=true;watch?.stop();g?.close();
    await Promise.all([lan,relay].filter(Boolean).map(closeServer));state.db.close();
  }
  try {
    relay=createRelay({readToken:credentials.READ_TOKEN,controlToken:credentials.CONTROL_TOKEN,publishToken:credentials.PUBLISH_TOKEN,dataDir:':memory:'});
    await listen(relay,0,'127.0.0.1');
    const port=relay.address().port;
    g=gateway(state,port,credentials,a=>!closed && !watch?.reason() && privateIp(a) && (numeric(a)&mask)===(numeric(ip)&mask));
    lan=https.createServer({...identity,minVersion:'TLSv1.2',requestTimeout:15000,headersTimeout:10000},g.handler);
    lan.maxConnections=128;
    await listen(lan,8790,ip);
    const origin=`https://${ip}:8790`;
    watch=watchProfile(selected,profile,()=>lan.closeAllConnections(),onProfileChange);
    return {origin,profileReason:watch.reason,base:`http://127.0.0.1:${port}`,token:credentials.PUBLISH_TOKEN,close,
      devices:()=>state.list().map(({fp,approved})=>({fingerprint:fp,approved:!!approved})),
      issue(){const expiresAt=Date.now()+120000;return {expiresAt,qrPayload:'veyrapair://pair?'+new URLSearchParams({origin,pin,ticket:state.issue(expiresAt)})};},
      confirm:fp=>state.confirm(fp),revoke:fp=>state.revoke(fp)};
  } catch(e){await close();throw e;}
}
