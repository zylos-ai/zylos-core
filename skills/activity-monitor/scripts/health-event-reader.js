import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadCoreModule } from './core-modules.js';
const { EventLogReader } = await loadCoreModule('event-log.js');
const { RUN_FILES } = await loadCoreModule('session-group-paths.js');
const { sceneTarget } = await loadCoreModule('runtime-credential.js');

/** Keep an uncommitted batch in memory; process restart replays F6 against F10 markers. */
export class HealthEventReader {
  constructor({coordinator,zylosDir,now=Date.now,warn=()=>{},createReader=file=>new EventLogReader(file,{warn}),quota,getControl=()=>null,expireControl=()=>{}}={}) {
    Object.assign(this,{coordinator,zylosDir,now,createReader,getControl,expireControl});this.streams=new Map();
    this.quota=quota??(()=>null);
  }
  async consumeScene(scene,identity,{hookHealth}={}) {
    if(!scene.runDir || !identity)return [];
    const file=path.join(scene.runDir,RUN_FILES.EVENTS);
    let stream=this.streams.get(scene.sessionGroup);
    if(!stream || stream.file!==file) {
      stream?.reader.close();stream={file,reader:this.createReader(file),pending:[]};this.streams.set(scene.sessionGroup,stream);
    }
    stream.pending.push(...stream.reader.read());
    const results=[];
    while(stream.pending.length) {
      const event=stream.pending[0];
      const auth = stream.auth;
      if (auth && (auth.runId !== scene.runId || auth.sessionId !== identity.session_id || auth.pid !== identity.claude_pid)) {
        // This result was requested by the discarded run, even if the next
        // run reused the same file and native session identity.
        stream.pending.shift();
        delete stream.auth;
        continue;
      }
      if (auth && auth.confirmed === undefined) {
        results.push({status:'awaiting_auth'});
        break;
      }
      if(event.type==='runtime_health' && event.runtime===scene.runtime) {
        const retry=['stop','stop_failure'].includes(event.event)
          ? this.coordinator.store?.(sceneTarget(scene)).read(scene.sessionGroup).failure_retry : null;
        const control=retry?.controlId ? this.getControl(retry.controlId) : null;
        // A claimed control can still be before paste. Keep this terminal hook
        // at the queue head until delivery settles, including across AM restart.
        if (control?.status === 'running') {
          if (auth) results.push({status:'awaiting_auth'});
          break;
        }
        const result=await this.coordinator.consumeHook(sceneTarget(scene),event,{identity,hookHealth,sessionGroup:scene.sessionGroup,quota:this.quota(identity,scene),runId:scene.runId,
          retryControl:control,expireControl:this.expireControl,auth,confirmAuth:(confirm,frozenNotice)=>{
            const pending = {runId:scene.runId,sessionId:identity.session_id,pid:identity.claude_pid,confirmed:undefined,frozenNotice};
            stream.auth = pending;
            void confirm().then(confirmed=>{pending.confirmed=confirmed;});
          }});
        results.push(result);
        if (result.status === 'awaiting_auth') break;
      }
      // A throwing atomic publication leaves this exact event at the head for retry.
      stream.pending.shift();
      delete stream.auth;
    }
    return results;
  }
  async consumeTurnFailures(activity, scene, identity, { turnFailure } = {}) {
    const { turnFailures } = activity;
    if (!scene?.present || !scene.ready || activity.runId !== scene.runId ||
        activity.sessionId !== identity.session_id || scene.sessionId !== identity.session_id ||
        activity.runtime !== identity.runtime || scene.runtime !== identity.runtime) {
      turnFailures.length = 0;
      return;
    }
    while (turnFailures.length) {
      const { turnId, failedAt, error, position, noticeMatch } = turnFailures[0];
      const digest = createHash('sha256').update(JSON.stringify([identity.session_id, turnId ?? position])).digest('hex').slice(0, 32);
      const eventId = digest.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
      await this.coordinator.consumeHook(sceneTarget(scene), {
        ...identity, schema_version: 1, source: 'transcript', event: 'stop_failure',
        event_id: eventId, received_at: failedAt, prompt_id: turnId, error, notice_match: noticeMatch,
      }, { identity, turnFailure, sessionGroup: scene.sessionGroup });
      // A failed publication keeps this exact fact at the head for retry.
      turnFailures.shift();
    }
  }
  close(){for(const stream of this.streams.values())stream.reader.close();this.streams.clear();}
}
