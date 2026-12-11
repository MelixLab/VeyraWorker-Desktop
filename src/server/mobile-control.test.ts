import {expect,it,vi} from 'vitest';
import {mobileControl} from './mobile-control.js';
import {startEmbedded,type ProfileReason} from '../../mobile-relay/embedded.mjs';
vi.mock('../../mobile-relay/embedded.mjs',()=>({startEmbedded:vi.fn()}));

it('reports a recoverable pause, preserves a confirmed change across polls, and permits explicit re-enable',async()=>{
  let reason:ProfileReason|undefined;
  const relay={origin:'test',base:'test',token:'test',profileReason:()=>reason,devices:()=>[],issue:()=>({expiresAt:1,qrPayload:'test'}),confirm:vi.fn(),revoke:vi.fn(),close:vi.fn(async()=>{})};
  const start=vi.mocked(startEmbedded).mockResolvedValue(relay);
  const detach=vi.fn();const control=mobileControl('.',()=>detach,false);
  const request=(a:string)=>control.request(a,undefined);
  await request('enable');reason='LAN_PROFILE_UNAVAILABLE';
  expect(await request('issue')).toMatchObject({code:409,state:{enabled:true,errorCode:reason}});
  reason=undefined;expect((await request('status')).state.errorCode).toBeUndefined();
  start.mock.calls[0][1]('LAN_INTERFACE_CHANGED');
  for(let i=0;i<2;i++)expect((await request('status')).state).toMatchObject({enabled:false,errorCode:'LAN_INTERFACE_CHANGED'});
  expect(detach).toHaveBeenCalledTimes(1);expect(relay.close).toHaveBeenCalledTimes(1);
  start.mockRejectedValueOnce(Object.assign(Error(),{code:'LAN_PROFILE_UNAVAILABLE'}));
  expect((await request('enable')).state.errorCode).toBe('LAN_PROFILE_UNAVAILABLE');
  expect((await request('status')).state.errorCode).toBe('LAN_PROFILE_UNAVAILABLE');
  expect(await request('enable')).toMatchObject({code:200,state:{enabled:true,errorCode:undefined}});
  await control.shutdown();expect(relay.close).toHaveBeenCalledTimes(2);expect((await request('enable')).code).toBe(409);
});
