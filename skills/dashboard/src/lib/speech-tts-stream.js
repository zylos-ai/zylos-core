import { SseHub } from './sse.js';
import { SseEventParser } from './fleet-poller.js';
import { callProvider, SpeechError, ERRORS, warnings } from './speech-routes.js';

function sentences(text, limit) {
  const result = [];
  for (const sentence of text.match(/[^.!?。！？\n]+[.!?。！？\n]*|[.!?。！？\n]+/gu) ?? []) {
    const chars = [...sentence];
    for (let offset = 0; offset < chars.length; offset += limit) {
      const part = chars.slice(offset, offset + limit).join('');
      if (part.trim()) result.push(part);
    }
  }
  return result;
}

function wav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new SpeechError('provider_error', 'Invalid WAV response');
  }
  let format, pcm;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (type === 'data' && length === 0xffffffff) {
      pcm = buffer.subarray(start);
      break;
    }
    if (start + length > buffer.length) throw new SpeechError('provider_error', 'Truncated WAV');
    if (type === 'fmt ' && length >= 16) {
      if (buffer.readUInt16LE(start) !== 1 || buffer.readUInt16LE(start + 14) !== 16) throw new SpeechError('provider_error', 'Expected 16-bit PCM');
      format = { encoding: 'pcm_s16le', channels: buffer.readUInt16LE(start + 2), rate: buffer.readUInt32LE(start + 4) };
    } else if (type === 'data') pcm = buffer.subarray(start, start + length);
    offset = start + length + (length % 2);
  }
  if (!format || !format.channels || !format.rate || !pcm?.length || pcm.length % (format.channels * 2)) {
    throw new SpeechError('provider_error', 'Invalid PCM WAV');
  }
  return { format, pcm };
}

async function emitBatch(entry, fields, info, signal, send, localWarnings, batchCall) {
  const parts = sentences(fields.text, Math.max(1, Math.floor(info.max_chars)));
  let format;
  for (const [seg, text] of parts.entries()) {
    if (signal.aborted) return;
    const result = await batchCall(() => callProvider(entry, '/v1/tts/synthesize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, text, format: 'wav', stream: false }), signal,
    }, async response => {
      const bytes = Buffer.from(await response.arrayBuffer());
      const header = response.headers.get('X-Zylos-Warnings');
      return { ...wav(bytes), warnings: warnings(header === null ? undefined : JSON.parse(header)) };
    }));
    if (!format) {
      format = result.format;
      const combined = [...new Map([...localWarnings, ...result.warnings].map(w => [JSON.stringify(w), w])).values()];
      await send('start', { format, provider: entry.component, warnings: combined });
    } else if (format.rate !== result.format.rate || format.channels !== result.format.channels) {
      throw new SpeechError('provider_error', 'PCM format changed between sentences');
    }
    const frame = Math.max(format.channels * 2, Math.floor(8192 / (format.channels * 2)) * format.channels * 2);
    for (let i = 0; i < result.pcm.length; i += frame) {
      await send('audio', { seg, data: result.pcm.subarray(i, i + frame).toString('base64') });
    }
    await send('segment_end', { seg, text });
  }
  await send('done', {});
}

async function emitNative(entry, fields, signal, send, localWarnings, touch) {
  let response;
  try {
    response = await fetch('http://' + entry.declaration.target + '/v1/tts/synthesize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, stream: true }), signal, redirect: 'error',
    });
  } catch { throw new SpeechError('provider_unreachable'); }
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel();
    throw new SpeechError('provider_error', 'Invalid native stream response');
  }
  let started = false, done = false;
  let format;
  const events = [];
  const parser = new SseEventParser(event => events.push(event));
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    touch();
    parser.push(decoder.decode(chunk, { stream: true }));
    if (parser.buffer.length + parser.data.reduce((sum, part) => sum + part.length, 0) > 1024 * 1024) throw new SpeechError('provider_error');
    for (const event of events.splice(0)) {
      const data = JSON.parse(event.data);
      if (done) throw new SpeechError('provider_error');
      if (event.event === 'start' && !started) {
        if (data.format?.encoding !== 'pcm_s16le' || !Number.isInteger(data.format.rate) || data.format.rate <= 0 ||
            !Number.isInteger(data.format.channels) || data.format.channels <= 0) throw new SpeechError('provider_error');
        started = true;
        format = data.format;
        const combined = [...new Map([...localWarnings, ...warnings(data.warnings)].map(w => [JSON.stringify(w), w])).values()];
        await send('start', { format: data.format, provider: entry.component, warnings: combined });
      } else if (event.event === 'error') {
        const code = Object.hasOwn(ERRORS, data.code) ? data.code : 'provider_error';
        throw new SpeechError(code, typeof data.message === 'string' ? data.message : code);
      } else if (!started) throw new SpeechError('provider_error');
      else if (event.event === 'audio' && Number.isSafeInteger(data.seg) && typeof data.data === 'string') {
        const pcm = Buffer.from(data.data, 'base64');
        if (!pcm.length || pcm.length % (format.channels * 2) || pcm.toString('base64') !== data.data) throw new SpeechError('provider_error');
        const frame = Math.max(format.channels * 2, Math.floor(8192 / (format.channels * 2)) * format.channels * 2);
        for (let offset = 0; offset < pcm.length; offset += frame) {
          await send('audio', { seg: data.seg, data: pcm.subarray(offset, offset + frame).toString('base64') });
        }
      }
      else if (event.event === 'segment_end' && Number.isSafeInteger(data.seg) && typeof data.text === 'string') await send('segment_end', { seg: data.seg, text: data.text });
      else if (event.event === 'done') { done = true; await send('done', {}); }
      else throw new SpeechError('provider_error');
    }
    if (done) break;
  }
  if (!done) throw new SpeechError('provider_error', 'Provider stream ended before done');
}

export async function streamTts(res, entry, fields, info, localWarnings) {
  const abort = new AbortController();
  const hub = new SseHub();
  const client = hub.addClient(res, null, { onClose: () => abort.abort() });
  let idle;
  let inFlight = 0;
  let timeoutCode;
  const expire = code => {
    timeoutCode = code;
    abort.abort();
  };
  const touch = () => {
    clearTimeout(idle);
    if (inFlight || abort.signal.aborted) return;
    idle = setTimeout(() => expire('provider_timeout'), 30_000);
    idle.unref?.();
  };
  const lifetime = setTimeout(() => expire('input_too_long'), 600_000);
  lifetime.unref?.();
  touch();
  const send = async (event, data) => {
    if (abort.signal.aborted) return;
    touch();
    if (!hub.sendTo(client, event, data)) abort.abort();
    // Give the transport a chance to drain between PCM chunks.
    await new Promise(resolve => setImmediate(resolve));
  };
  const batchCall = async callback => {
    inFlight++;
    touch();
    try { return await callback(); }
    finally { inFlight--; touch(); }
  };
  try {
    if (info.stream_output === true) await emitNative(entry, fields, abort.signal, send, localWarnings, touch);
    else await emitBatch(entry, fields, info, abort.signal, send, localWarnings, batchCall);
  } catch (error) {
    if (timeoutCode) {
      hub.sendTo(client, 'error', { code: timeoutCode, message: timeoutCode, recoverable: ERRORS[timeoutCode][1] });
    } else if (!abort.signal.aborted) {
      const code = error instanceof SpeechError ? error.code : 'provider_error';
      await send('error', { code, message: error.message, recoverable: ERRORS[code]?.[1] ?? true });
    }
  } finally {
    clearTimeout(idle);
    clearTimeout(lifetime);
    hub.closeAll();
    abort.abort();
  }
}
