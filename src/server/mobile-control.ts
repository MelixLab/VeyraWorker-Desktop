import type { EmbeddedRelay, Device, ProfileReason } from '../../mobile-relay/embedded.mjs';

type State = {enabled:boolean; origin?:string; devices:Device[]; qrPayload?:string; expiresAt?:number; errorCode?:ProfileReason; error?:string};

export function mobileControl(dir:string, attach:(relay:EmbeddedRelay)=>()=>void, external:boolean) {
  let relay:EmbeddedRelay|undefined, detach:(()=>void)|undefined, lastReason:ProfileReason|undefined;
  let queue = Promise.resolve();
  let closing = false;
  const serialized = <T>(fn:()=>Promise<T>) => {
    const result=queue.then(fn); queue=result.then(()=>{},()=>{}); return result;
  };
  const state = ():State => ({enabled:!!relay,origin:relay?.origin,devices:relay?.devices()??[],errorCode:relay?.profileReason()??lastReason});
  async function stop(){const old=relay;relay=undefined;detach?.();detach=undefined;await old?.close();}
  return {
    state,
    shutdown(){closing=true;return serialized(stop);},
    request(action:string,fp:unknown){return serialized(async()=>{
      try {
        if(action==='status'){
          return {code:200,state:state()};
        }
        if(closing)throw Error();
        if(action==='enable'&&!relay){
          if(external)return {code:409,state:{...state(),error:'A separately configured relay is active.'}};
          // Lazy import: an unsupported system Node cannot break ordinary desktop startup.
          const {startEmbedded}=await import('../../mobile-relay/embedded.mjs');
          const instance=await startEmbedded(dir,reason=>{void serialized(async()=>{
            if(relay===instance){lastReason=reason;await stop();}
          });});
          relay=instance;lastReason=undefined;
          if(closing)throw Error();
          detach=attach(instance);
        }
        if(action==='disable'){await stop();lastReason=undefined;}
        else if(action==='issue'||action==='enable'){
          if(!relay)throw Error();
          if(relay.profileReason())return {code:409,state:state()};
          return {code:200,state:{...state(),...relay.issue()}};
        } else if(action==='confirm'||action==='revoke'){
          if(typeof fp!=='string'||!/^[-\w]{43}$/.test(fp)||!relay)throw Error();
          relay[action](fp);
        } else throw Error();
        return {code:200,state:state()};
      } catch (e) {
        if(action==='enable'){
          await stop();
          if(e instanceof Error && 'code' in e && e.code==='LAN_PROFILE_UNAVAILABLE'){
            lastReason=e.code;return {code:409,state:state()};
          }
        }
        const message=action==='enable'?'Cannot start mobile control. Check the private LAN adapter, port 8790 and bundled runtime.':'Mobile control request rejected.';
        return {code:409,state:{...state(),error:message}};
      }
    });}
  };
}
