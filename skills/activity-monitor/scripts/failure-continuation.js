export const FAILURE_RETRY_DELAYS = [30000, 120000, 300000];
const SERVICE_ERROR_NOTICE_DELAY_MS = 5 * 60 * 1000;
const SETTLED_NOTICE_OUTCOMES = new Set(['sent', 'uncertain', 'suppressed']);
export const RETRYABLE_FAILURES = new Set(['server_error', 'overloaded', 'network_error']);

export function reduceFailureContinuation(state, {event, identity, runId, pending, control, eligible}) {
  const retryable = event.event === 'stop_failure' && RETRYABLE_FAILURES.has(event.error) && eligible &&
    (!event.notice_match || ['temporary', 'warning'].includes(event.notice_match.kind));
  if (retryable) {
    const last = event.received_at;
    const since = state.service_error?.since ?? last;
    state.service_error = { since, last };
    const outcome = state.last_notice_outcome;
    const alreadyNotified = outcome?.observed_at >= since && SETTLED_NOTICE_OUTCOMES.has(outcome.status);
    if (pending && !alreadyNotified && last - since >= SERVICE_ERROR_NOTICE_DELAY_MS &&
        state.pending_notice?.status !== 'sending') {
      state.pending_notice = pending;
    }
  } else {
    delete state.service_error;
    if (pending) state.pending_notice = pending;
  }

  if (!runId) return false;
  let retry=state.failure_retry;
  if(retry && (retry.runId!==runId || retry.sessionId!==identity.session_id || retry.pid!==identity.claude_pid)) {
    delete state.failure_retry;retry=null;control=null;
  }
  if(control?.status==='failed') {
    delete state.failure_retry;return true;
  }
  const submitted=control?.status==='done' && retry && event.received_at>=retry.dueAt;
  if(event.event==='stop') {
    if(submitted) {
      delete state.failure_retry;
      if (state.pending_notice?.status !== 'sending') delete state.pending_notice;
    }
    return false;
  }
  if(!retryable) {
    delete state.failure_retry;return false;
  }
  const continuing=retry && submitted;
  const attempts=continuing ? retry.attempts+1 : 1;
  const next={runId,sessionId:identity.session_id,pid:identity.claude_pid,eventId:event.event_id,
    failedAt:event.received_at,attempts};
  if(attempts>3) {
    delete state.failure_retry;
  } else {
    state.failure_retry={...next,dueAt:event.received_at+FAILURE_RETRY_DELAYS[attempts-1]};
  }
  return true;
}

// Use the existing control lifecycle. Running means claimed, not confirmed sent.
export async function processFailureContinuation({store,scene,identity,bindTarget,insertControl,
  sessionGroup=scene.sessionGroup ?? 'origin',scope=scene.sessionGroup,readNativeActivity=()=>null,
  getPending=()=>null,getControl,expireControl=()=>{},now=Date.now}) {
  const state=store.read(sessionGroup),retry=state.failure_retry;
  if(!retry)return;
  const current=await identity();
  if(!current?.ready || current.runId!==retry.runId || current.sessionId!==retry.sessionId || current.runtime!==scene.runtime) {
    delete state.failure_retry;store.write(state,sessionGroup);return;
  }
  const control=retry.controlId ? getControl(retry.controlId) : null;
  if(retry.controlId && (!control || ['timeout','superseded','failed'].includes(control.status))) {
    delete state.failure_retry;store.write(state,sessionGroup);return;
  }
  let native;try{native=readNativeActivity();}catch{/* Do not infer unobserved round history. */}
  const ownDelivery=control && ['running','done'].includes(control.status);
  const resumed=!ownDelivery && Number.isFinite(native?.turnStartedAt) && native.turnStartedAt>retry.failedAt;
  const pending=now()>=retry.dueAt && control?.status!=='done' &&
    getPending(scope===null?undefined:{sessionGroups:[scope]});
  if(resumed || pending) {
    if(retry.controlId)await expireControl(retry.controlId);
    delete state.failure_retry;
    if (state.pending_notice?.status !== 'sending') delete state.pending_notice;
    store.write(state,sessionGroup);return;
  }
  if(retry.controlId)return;
  const binding=await bindTarget();
  const row=insertControl('Continue',{sessionGroup:scope,
    targetBinding:{...binding,expectedSessionId:retry.sessionId},priority:0,requireIdle:true,
    bypassState:false,appendAckSuffix:false,availableAt:Math.ceil(retry.dueAt/1000)});
  state.failure_retry={...retry,controlId:row.id};store.write(state,sessionGroup);
}
