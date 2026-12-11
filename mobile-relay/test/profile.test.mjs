import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {watchProfile} from '../embedded.mjs';

const selected={ip:'192.168.1.8',index:7,prefix:24,guid:'first'};
const tick=async t=>{t.mock.timers.tick(2000);await Promise.resolve();};
test('probe failure suspends access; only a verified match resumes it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const samples=[Error('timeout'),{},selected];let suspended=0;
  const watcher=watchProfile(selected,index=>{assert.equal(index,7);const p=samples.shift();if(p instanceof Error)throw p;return p;},()=>suspended++,assert.fail);
  for(const expected of ['LAN_PROFILE_UNAVAILABLE','LAN_PROFILE_UNAVAILABLE',undefined]){
    await tick(t);assert.equal(watcher.reason(),expected);
  }
  assert.equal(suspended,1);watcher.stop();
});
for(const [name,p] of Object.entries({address:{...selected,ip:'192.168.1.9'},prefix:{...selected,prefix:25},replacement:{...selected,guid:'other'},disabled:{changed:true}})){
  test(`confirmed ${name} invalidates listener before notifying and does not retry`,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});const events=[];
    const w=watchProfile(selected,()=>p,()=>events.push(w.reason()),reason=>events.push(reason));
    await tick(t);await tick(t);assert.deepEqual(events,['LAN_INTERFACE_CHANGED','LAN_INTERFACE_CHANGED']);w.stop();
  });
}
test('shutdown ignores an outstanding probe and never rearms it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let finish,queries=0;
  const w=watchProfile(selected,()=>{queries++;return new Promise(r=>{finish=r;});},assert.fail,assert.fail);
  await tick(t);w.stop();finish({changed:true});await Promise.resolve();await tick(t);assert.equal(queries,1);assert.equal(w.reason(),undefined);
});
test('actual PowerShell selector ignores a secondary NIC but detects disabled selected NIC', {skip:process.platform!=='win32'},()=>{
  const script=fileURLToPath(new URL('../lan-profile.ps1',import.meta.url)).replaceAll("'","''");
  const output=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference='Stop'; $status='Up'
    function Get-NetAdapter([switch]$Physical) { [pscustomobject]@{ifIndex=7;Status=$status;InterfaceGuid='first'}; [pscustomobject]@{ifIndex=8;Status='Up';InterfaceGuid='second'} }
    function Get-NetIPAddress { foreach($i in 7,8){[pscustomobject]@{InterfaceIndex=$i;AddressFamily='IPv4';AddressState='Preferred';PrefixLength=24;IPAddress="192.168.1.$i"}} }
    & '${script}' -SelectedIndex 7; $status='Disabled'; & '${script}' -SelectedIndex 7
  `],{encoding:'utf8'});
  const [first,disabled]=output.trim().split(/\r?\n/).map(s=>JSON.parse(s));assert.equal(first.index,7);assert.deepEqual(disabled,{changed:true});
});
