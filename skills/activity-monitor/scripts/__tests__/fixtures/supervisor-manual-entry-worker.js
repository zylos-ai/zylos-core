import { healthTarget } from '../../../../../cli/lib/runtime-credential.js';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { startSupervisor } from '../../supervisor-main.js';
import { SupervisorScenes } from '../../supervisor-scenes.js';
import { RestartRequestStore } from '../../restart-request-store.js';
import { createStore } from '../../../../comm-bridge/scripts/c4-v2-store.js';
const Database=createRequire(new URL('../../../../comm-bridge/package.json',import.meta.url))('better-sqlite3');
const [socketPath,binary,mode,pause]=process.argv.slice(2),root=process.env.ZYLOS_DIR;
const database=new Database(path.join(root,'comm-bridge/c4.db'));
const db=createStore(database,{readConfig:()=>({state:'ok',config:{runtime:'claude',session_mode:mode}})});
let holding=true;const alerts=[];
const requests=new RestartRequestStore({file:path.join(root,'activity-monitor/restart-requests.json')}),publish=requests.publish;
requests.publish=(...args)=>{if(pause==='before-remove'&&args[1].length===0){process.send({barrier:'before-remove'});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}publish(...args);if(pause==='after-remove'&&args[1].length===0){process.send({barrier:'after-remove'});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}if(pause==='commit'){process.send({barrier:'committed'});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}};
const scenes=new SupervisorScenes({env:process.env,connectionOptions:{socketPath,binary},readMode:()=>({mode,keyPresent:true}),readActivity:()=>({state:'idle',idleSince:1}),readUsage:()=>null});
const observe=scenes.observeGroup.bind(scenes);scenes.observeGroup=async group=>{const scene=await observe(group);return holding&&scene.present?{...scene,processRunning:undefined}:scene;};
const service=await startSupervisor({env:process.env,db:{...db,getDb:()=>database,getModeTransition:()=>holding?{phase:'fixture_hold'}:db.getModeTransition()},scenes,requestStore:requests,
 readMode:()=>({mode,keyPresent:true}),readConfiguration:()=>({mode,runtime:'claude',capacity:2}),resolveHealthTarget:()=>healthTarget('claude'),
 machineTasks:{tick(){},stop(){}},legacyStatus:{tick(){},close(){}},sendAlert:(target,message)=>{alerts.push({target,message});},log:()=>{},loopOptions:{schedule:()=>1,cancel:()=>{}}});
process.send({ready:true});
process.on('message',async command=>{try{
 if(command==='release')holding=false;
 if(command==='tick')await service.supervisor.loop.tick();
 if(command==='stop'){await service.stop();database.close();process.send({stopped:true});process.disconnect();return;}
 const events=path.join(root,'activity-monitor/supervisor-events.jsonl');
 const crashes=fs.existsSync(events)?fs.readFileSync(events,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(row=>row.event==='crash_detected').length:0;
 process.send({requests:requests.read(),fences:db.listDrainFences(),alerts,crashes});
}catch(error){process.send({error:error.stack});}});
