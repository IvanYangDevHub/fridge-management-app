const RATE = 16000;
const LIMIT = 60;

export function encodeWavPcm16(samples: Float32Array, sampleRate = RATE): ArrayBuffer {
  if (!samples.length || sampleRate !== RATE) throw new RangeError('需要 16 kHz 音訊');
  const length = Math.min(samples.length, RATE * LIMIT);
  const wav = new ArrayBuffer(44 + length * 2);
  const view = new DataView(wav);
  const tag = (offset: number, text: string) => new Uint8Array(wav, offset, text.length).set(new TextEncoder().encode(text));
  tag(0, 'RIFF');
  view.setUint32(4, wav.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return wav;
}

type AudioSamples = Pick<AudioBuffer, 'sampleRate' | 'length' | 'numberOfChannels' | 'getChannelData'>;

export function resampleTo16kMono(buffer: AudioSamples) {
  const step = buffer.sampleRate / RATE;
  const mono = new Float32Array(Math.min(RATE * LIMIT, Math.floor(buffer.length / step)));
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel);
    for (let i = 0; i < mono.length; i++) {
      const position = i * step;
      const left = Math.floor(position);
      const right = Math.min(left + 1, samples.length - 1);
      mono[i] += (samples[left] + (samples[right] - samples[left]) * (position - left)) / buffer.numberOfChannels;
    }
  }
  return mono;
}

export function hasAudibleSound(samples: Float32Array, sampleRate: number) {
  return samples.length >= sampleRate && samples.some(value => Math.abs(value) >= 0.01);
}

function audioContext() {
  return globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

export function isVoiceRecordingSupported() {
  return typeof navigator.mediaDevices?.getUserMedia === 'function' && !!audioContext() && typeof MediaRecorder === 'function';
}

export type VoiceErrorCode = 'NotAllowedError' | 'NotFoundError' | 'NotReadableError' | 'no_sound' | 'other';

export class VoiceRecorderError extends Error {
  constructor(public readonly code: VoiceErrorCode) {
    super(code === 'no_sound' ? '沒有聽到聲音' : '錄音失敗');
  }
}

/** One session. start and stop share the same result, including an automatic stop. */
export function createVoiceRecorder(onSeconds?: (seconds: number) => void) {
  let cancelled = false;
  let recorder: MediaRecorder | undefined;
  let result: Promise<ArrayBuffer | null> | undefined;
  // Set by "停止並送出", the 60-second deadline or cancel; any other stop means the microphone stream ended.
  let requested = false;

  let deadline: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  function clearTimers() {
    clearTimeout(deadline);
    clearInterval(timer);
  }

  function stop() {
    if (recorder?.state === 'recording') {
      requested = true;
      recorder.stop();
    }
    return result;
  }

  async function record() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks: Blob[] = [];
    try {
      if (cancelled) return null;
      await new Promise<void>((resolve, reject) => {
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = event => chunks.push(event.data);
        // A device unplugged or permission revoked also fires stop: the partial recording is discarded as a failure.
        recorder.onstop = () => requested ? resolve() : reject(new VoiceRecorderError('other'));
        recorder.onerror = () => reject(new Error('錄音失敗'));
        recorder.start();
        const started = Date.now();
        deadline = setTimeout(() => {
          clearInterval(timer);
          stop();
          onSeconds?.(LIMIT);
        }, LIMIT * 1000);
        timer = setInterval(() => onSeconds?.(Math.floor((Date.now() - started) / 1000)), 1000);
        onSeconds?.(0);
      });
    } finally {
      clearTimers();
      stream.getTracks().forEach(track => track.stop());
      recorder = undefined;
    }

    if (cancelled) return null;
    const Context = audioContext()!;
    const context = new Context();
    try {
      const decoded = await context.decodeAudioData(await new Blob(chunks).arrayBuffer());
      const samples = resampleTo16kMono(decoded);
      if (!hasAudibleSound(samples, RATE)) throw new VoiceRecorderError('no_sound');
      return encodeWavPcm16(samples);
    } finally {
      await context.close();
    }
  }

  async function run() {
    try {
      const wav = await record();
      return cancelled ? null : wav;
    } catch (error) {
      if (cancelled) return null;
      if (error instanceof VoiceRecorderError) throw error;
      const name = error instanceof Error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'NotFoundError' || name === 'NotReadableError')
        throw new VoiceRecorderError(name);
      throw new VoiceRecorderError('other');
    }
  }

  return {
    start: () => result ??= run(),
    stop,
    cancel() {
      cancelled = true;
      clearTimers();
      stop();
    },
  };
}
