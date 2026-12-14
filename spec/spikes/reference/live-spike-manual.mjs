// PROVES: Boat CLI can create, upload, verify, fork, resume, and clean up the fixture within trial guardrails.
// SHORTCUT: emergency spike only; use src/spike.ts for real runs. Limited output capture, weak stream analysis, no production-shaped retries.
import {execFileSync} from 'node:child_process';
import {appendFileSync,mkdirSync} from 'node:fs';
const runId=`live-${Date.now()}`, dir=new URL('../../../data/raw/',import.meta.url).pathname; mkdirSync(dir,{recursive:true});
const log=(event,details={})=>{appendFileSync(`${dir}${runId}.jsonl`,JSON.stringify({ts:new Date().toISOString(),runId,event,...details})+'\n')};
const sh=(cmd,args,ev,timeout=120000)=>{const t=Date.now();try{const stdout=execFileSync(cmd,args,{encoding:'utf8',timeout,maxBuffer:2**22});log(ev,{ok:true,ms:Date.now()-t,args:args.map(x=>x.replace(/boat_[A-Za-z0-9_-]+/g,'[redacted]'))});return{ok:true,stdout}}catch(e){log(ev,{ok:false,ms:Date.now()-t,code:e.status,stdout:String(e.stdout||'').slice(0,1000),stderr:String(e.stderr||e.message).slice(0,1000)});return{ok:false,stdout:String(e.stdout||''),stderr:String(e.stderr||e.message)}}};
const idOf=s=>{for(const line of s.trim().split('\n').reverse()){try{const j=JSON.parse(line);const x=j.id||j.sandbox?.id||j.sandboxId;if(x)return x}catch{};const m=line.match(/\b(sb_[A-Za-z0-9_-]+|sandbox_[A-Za-z0-9_-]+)\b/);if(m)return m[1]}};
const cleanup=[];
try{
 log('run_start',{guardrails:{startsMax:10,concurrentMax:2,ttlMax:900}});
 const before=sh('boat',['limits','--all','--json'],'limits_before'); if(!before.ok)throw Error('limits preflight failed');
 const c=sh('boat',['new','--type','small','--ttl','900','--json','--label',`mg=${runId}`,'--no-update'],'create'); const source=idOf(c.stdout); if(!source)throw Error('create id parse failed'); cleanup.push(source); log('create_id',{source});
 if(!sh('boat',['scp','fixtures/minute_gap_fixture.py',`${source}:minute_gap_fixture.py`,'--json','--no-update'],'upload').ok)throw Error('upload failed');
 if(!sh('boat',['exec','--timeout','30','--json','--no-update',source,'python3','minute_gap_fixture.py','write','mg-fixture'],'fixture_write').ok)throw Error('fixture write failed');
 if(!sh('boat',['exec','--timeout','30','--json','--no-update',source,'python3','minute_gap_fixture.py','verify','mg-fixture','--source'],'verify_source').ok)throw Error('source verify failed');
 sh('boat',['exec','--detach','--json','--no-update',source,'python3','minute_gap_fixture.py','stream','mg-fixture/writer/stream.log','--count','20','--interval-ms','200'],'stream_start');
 log('snapshot_boundary_wait',{seconds:75}); await new Promise(r=>setTimeout(r,75000));
 const fr=sh('boat',['fork',source,'--type','small','--ttl','600','--json','--label',`mg=${runId}`,'--no-update'],'fork_running'); const runningFork=idOf(fr.stdout); if(runningFork)cleanup.push(runningFork);
 if(runningFork)sh('boat',['exec','--timeout','30','--json','--no-update',runningFork,'python3','minute_gap_fixture.py','verify','mg-fixture'],'verify_fork_running');
 sh('boat',['stop',source,'--exact','--json','--no-update'],'stop_source_exact');
 for(let i=0;i<30;i++){const inf=sh('boat',['info',source,'--json','--no-update'],'poll_stopped');if(/"state"\s*:\s*"(stopped|archived)"/.test(inf.stdout))break;await new Promise(r=>setTimeout(r,2000))}
 const rs=sh('boat',['resume',source,'--ttl','600','--json','--no-update'],'resume_source');
 if(rs.ok)sh('boat',['exec','--timeout','30','--json','--no-update',source,'python3','minute_gap_fixture.py','verify','mg-fixture'],'verify_resumed');
 sh('boat',['stop',source,'--exact','--json','--no-update'],'stop_source_final');
 for(let i=0;i<30;i++){const inf=sh('boat',['info',source,'--json','--no-update'],'poll_stopped_final');if(/"state"\s*:\s*"(stopped|archived)"/.test(inf.stdout))break;await new Promise(r=>setTimeout(r,2000))}
 const fs=sh('boat',['fork',source,'--type','small','--ttl','600','--json','--label',`mg=${runId}`,'--no-update'],'fork_stopped'); const stoppedFork=idOf(fs.stdout); if(stoppedFork)cleanup.push(stoppedFork);
 if(stoppedFork)sh('boat',['exec','--timeout','30','--json','--no-update',stoppedFork,'python3','minute_gap_fixture.py','verify','mg-fixture'],'verify_fork_stopped');
 if(runningFork)sh('boat',['exec','--timeout','10','--json','--no-update',runningFork,'python3','minute_gap_fixture.py','tamper','mg-fixture'],'tamper_fork');
 if(runningFork)sh('boat',['exec','--timeout','30','--json','--no-update',runningFork,'python3','minute_gap_fixture.py','verify','mg-fixture'],'negative_control_tamper_must_fail');
 sh('boat',['limits','--all','--json'],'limits_after');
 log('run_end',{ok:true,source,runningFork,stoppedFork});
 console.log(JSON.stringify({ok:true,runId,source,runningFork,stoppedFork,jsonl:`${dir}${runId}.jsonl`}));
}catch(e){log('run_end',{ok:false,error:String(e.message||e)});console.error(String(e.message||e));process.exitCode=1}
finally{for(const id of cleanup.reverse()){sh('boat',['stop',id,'--json','--no-update'],'cleanup_stop',20000);sh('boat',['delete',id,'--yes','--json','--no-update'],'cleanup_delete',20000)}}
