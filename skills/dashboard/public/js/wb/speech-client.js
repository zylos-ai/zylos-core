// Browser helpers for the speech capability API (docs/api.md, "Speech capabilities (v1)").
// Pure functions only; the microphone and playback controllers build on them.

export const CAPABILITIES_PATH = '/api/capabilities/v1';
export const STT_TICKET_PATH = '/api/capabilities/v1/stt/stream-ticket';
export const STT_STREAM_PATH = '/api/capabilities/v1/stt/stream';
export const TTS_SYNTHESIZE_PATH = '/api/capabilities/v1/tts/synthesize';
export const STT_PROTOCOL = 'zylos.stt.v1';
export const STT_RATE = 16000;
// Core accepts at most 4096 characters per synthesis request.
export const TTS_MAX_CHARS = 4096;

const WORD_START = /^[\p{L}\p{N}]/u;
const WORD_END = /[\p{L}\p{N}\p{P}]$/u;
// CJK scripts plus CJK and full-width punctuation (。、「」：，！？), which take no space after them either.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/** Joins two pieces of dictated text: a space between words, none around CJK text or existing whitespace. */
export function joinSpeech(before, after) {
  if (!before) return after;
  if (!after) return before;
  if (/\s$/u.test(before) || /^\s/u.test(after)) return before + after;
  const last = before.slice(-1), first = after[0];
  if (CJK.test(last) || CJK.test(first)) return before + after;
  return WORD_END.test(last) && WORD_START.test(first) ? `${before} ${after}` : before + after;
}

/**
 * Builds the input text of one dictation session from stream events.
 * A partial replaces its segment's whole text; finals are immutable; segments read in ascending order.
 * `committed` is the text before the session plus all finals; `interim` is the unfinished text after it.
 */
export function createTranscript(prefix = '') {
  const segments = new Map();
  function view() {
    const ordered = [...segments.entries()].sort((a, b) => a[0] - b[0]);
    let committed = prefix, interim = '', open = false;
    for (const [, segment] of ordered) {
      if (!segment.text) continue;
      if (!open && segment.final) committed = joinSpeech(committed, segment.text);
      else {
        open = true;
        interim = interim ? joinSpeech(interim, segment.text) : segment.text;
      }
    }
    // The interim text continues the committed text, so it carries the separator it will have once final.
    const joined = interim ? joinSpeech(committed, interim) : committed;
    return { committed, interim: joined.slice(committed.length), text: joined };
  }
  return {
    apply(event) {
      if (!event || !Number.isInteger(event.seg) || typeof event.text !== 'string') return false;
      const current = segments.get(event.seg);
      if (current?.final) return false;
      if (event.type === 'partial') segments.set(event.seg, { text: event.text, final: false });
      else if (event.type === 'final') segments.set(event.seg, { text: event.text, final: true });
      else return false;
      return true;
    },
    // Unfinished partials are discarded when a session ends without their finals.
    dropInterim() {
      for (const [seg, segment] of segments) if (!segment.final) segments.delete(seg);
    },
    view
  };
}

/**
 * Plain text for read-aloud from a message's Markdown: code blocks are removed, inline code keeps its text,
 * links keep their label, and Markdown markers, HTML tags and table rules are dropped.
 */
export function speakableText(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.slice(marker[0].length).trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    // Indented code (four spaces or a tab) outside lists is code too.
    if (/^( {4}|\t)/.test(line) && !/^\s*([-*+]|\d+[.)])\s/.test(line)) continue;
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) continue;
    let text = line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s{0,3}>\s?/, '')
      .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
      .replace(/^\s*([-*_]\s*){3,}$/, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<\/?[a-zA-Z][^>]*>/g, '')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, '$1$2')
      .replace(/~~(.+?)~~/g, '$1');
    if (/^\s*\|.*\|\s*$/.test(text)) text = text.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()).filter(Boolean).join(', ');
    out.push(text.trim());
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Splits text into requests of at most `max` characters, preferring paragraph, then sentence, then word breaks. */
export function splitForSynthesis(text, max = TTS_MAX_CHARS) {
  const parts = [];
  let rest = String(text ?? '').trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n');
    if (cut < max / 2) {
      const sentence = Math.max(...['。', '！', '？', '. ', '! ', '? ', '；', '; '].map(mark => {
        const at = window.lastIndexOf(mark);
        return at < 0 ? -1 : at + mark.trimEnd().length;
      }));
      cut = sentence >= max / 2 ? sentence : window.lastIndexOf(' ');
    }
    if (cut < max / 2) cut = max;
    const part = rest.slice(0, cut).trim();
    if (part) parts.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Incremental parser for a text/event-stream body; returns completed `{event, data}` records. */
export function createSseParser() {
  let buffer = '';
  return function push(chunk) {
    buffer += chunk;
    const records = [];
    let end;
    while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer[end] === '\r' ? 4 : 2));
      let event = 'message';
      const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (!data.length) continue;
      try {
        records.push({ event, data: JSON.parse(data.join('\n')) });
      } catch {
        records.push({ event: 'error', data: { code: 'invalid_response', recoverable: false } });
      }
    }
    return records;
  };
}

/** Decodes base64 signed 16-bit little-endian PCM into one Float32Array per channel. */
export function decodePcm(base64, channels = 1, atob = globalThis.atob) {
  const binary = atob(base64);
  const frames = Math.floor(binary.length / (2 * channels));
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const at = (frame * channels + channel) * 2;
      let value = binary.charCodeAt(at) | binary.charCodeAt(at + 1) << 8;
      if (value & 0x8000) value -= 0x10000;
      out[channel][frame] = value / 32768;
    }
  }
  return out;
}

/** The capability entries this page can use, from GET /api/capabilities/v1 (or nothing on any failure). */
export function usableCapabilities(payload) {
  return {
    stt: payload?.stt?.available === true ? payload.stt : null,
    tts: payload?.tts?.available === true ? payload.tts : null
  };
}

/** The i18n key for a speech error code (API codes, plus the browser-side ones this page raises). */
export function speechErrorKey(code) {
  const known = ['insufficient_scope', 'provider_not_configured', 'provider_unreachable', 'provider_timeout',
    'rate_limited', 'quota_exceeded', 'provider_auth_failed', 'input_too_long', 'unsupported_format',
    'microphone_denied', 'microphone_unavailable', 'insecure_context', 'nothing_to_read', 'connection_lost'];
  return `chat.speech.error.${known.includes(code) ? code : 'generic'}`;
}
