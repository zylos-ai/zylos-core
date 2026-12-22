// AudioWorklet that turns microphone input into 16 kHz mono signed 16-bit PCM, posted in 100 ms chunks.
// Loaded with audioWorklet.addModule(); `sampleRate`, `registerProcessor` and `AudioWorkletProcessor` are
// globals of the worklet scope.

const TARGET_RATE = 16000;
const CHUNK = TARGET_RATE / 10;

class SpeechCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / TARGET_RATE;
    this.position = 0;
    this.previous = 0;
    // Averaging window for decimation, so higher capture rates do not alias into the speech band.
    this.sum = 0;
    this.count = 0;
    this.chunk = new Int16Array(CHUNK);
    this.filled = 0;
    this.port.onmessage = event => {
      if (event.data !== 'flush') return;
      this.flush();
      this.port.postMessage('flushed');
    };
  }

  push(value) {
    const clamped = Math.max(-1, Math.min(1, value));
    this.chunk[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    if (this.filled === CHUNK) this.flush();
  }

  flush() {
    if (!this.filled) return;
    const out = this.chunk.slice(0, this.filled);
    this.filled = 0;
    this.port.postMessage(out.buffer, [out.buffer]);
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const frames = channels[0].length;
    for (let i = 0; i < frames; i++) {
      let mixed = 0;
      for (const channel of channels) mixed += channel[i];
      mixed /= channels.length;
      if (this.step === 1) {
        this.push(mixed);
        continue;
      }
      if (this.step < 1) {
        // Upsampling (capture below 16 kHz): linear interpolation between neighbouring input samples.
        while (this.position < 1) {
          this.push(this.previous + (mixed - this.previous) * this.position);
          this.position += this.step;
        }
        this.position -= 1;
        this.previous = mixed;
        continue;
      }
      this.sum += mixed;
      this.count++;
      this.position += 1;
      if (this.position >= this.step) {
        this.position -= this.step;
        this.push(this.sum / this.count);
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}

registerProcessor('zylos-speech-capture', SpeechCaptureProcessor);
