/**
 * AudioWorkletProcessor for Pianora live microphone piano recording.
 * Captures raw mono PCM (with echoCancellation / noiseSuppression / AGC disabled
 * on getUserMedia) and streams blocks to the main thread for 16 kHz resampling and
 * live RMS metering.
 */
class PcmRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(2048);
    this._offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    let read = 0;
    while (read < ch0.length) {
      const space = this._buf.length - this._offset;
      const take = Math.min(space, ch0.length - read);
      this._buf.set(ch0.subarray(read, read + take), this._offset);
      this._offset += take;
      read += take;
      if (this._offset >= this._buf.length) {
        const out = this._buf;
        this._buf = new Float32Array(2048);
        this._offset = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}

registerProcessor('pianora-pcm-recorder', PcmRecorderProcessor);
