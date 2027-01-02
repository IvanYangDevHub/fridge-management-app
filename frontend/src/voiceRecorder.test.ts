import { afterEach, expect, it, vi } from 'vitest';
import * as voice from './voiceRecorder';

it('writes exactly one PCM mono fmt and data chunk with clipped little endian samples', () => {
  const wav = voice.encodeWavPcm16(Float32Array.of(-2, 0, 2));
  expect([...new Uint8Array(wav)]).toEqual([
    82,73,70,70, 42,0,0,0, 87,65,86,69, 102,109,116,32, 16,0,0,0,
    1,0,1,0,128,62,0,0,0,125,0,0,2,0,16,0, 100,97,116,97, 6,0,0,0, 0,128,0,0,255,127,
  ]);
  expect(voice.encodeWavPcm16(new Float32Array(960001)).byteLength).toBe(1920044);
  expect(() => voice.encodeWavPcm16(new Float32Array())).toThrow();
  expect(() => voice.encodeWavPcm16(Float32Array.of(1), 8000)).toThrow();
});

function audio(sampleRate: number, ...channels: Float32Array<ArrayBuffer>[]) {
  return { sampleRate, length: channels[0].length, numberOfChannels: channels.length, getChannelData: (i: number) => channels[i] };
}

it('mixes stereo and linearly interpolates at 16 kHz', () => {
  expect([...voice.resampleTo16kMono(audio(8000, Float32Array.of(0, 1), Float32Array.of(0, 0)))])
    .toEqual([0, 0.25, 0.5, 0.5]);
  expect([...voice.resampleTo16kMono(audio(48000, Float32Array.of(1, 2, 3, 4, 5, 6)))]).toEqual([1, 4]);
});

it('requires one second and audible sound', () => {
  expect(voice.hasAudibleSound(Float32Array.of(1), 16000)).toBe(false);
  expect(voice.hasAudibleSound(new Float32Array(16000).fill(0.0001), 16000)).toBe(false);
  expect(voice.hasAudibleSound(new Float32Array(16000).fill(-0.1), 16000)).toBe(true);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function microphone() {
  vi.useFakeTimers();
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] };
  const getUserMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const close = vi.fn().mockResolvedValue(undefined);
  const decode = vi.fn().mockResolvedValue(audio(16000, new Float32Array(16000).fill(.2)));
  class Context {
    close = close;
    decodeAudioData = decode;
  }
  vi.stubGlobal('AudioContext', Context);
  const started = vi.fn();
  let recorder: Recorder;
  class Recorder {
    ondataavailable!: (event: { data: Blob }) => void;
    onstop!: () => void;
    onerror!: () => void;
    state = 'inactive';
    start() { recorder = this; this.state = 'recording'; started(); }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob(['audio']) });
      this.onstop();
    }
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  // The browser stops on its own when the microphone stream ends (device unplugged, permission revoked).
  const end = () => {
    recorder.state = 'inactive';
    recorder.ondataavailable({ data: new Blob(['audio']) });
    recorder.onstop();
  };
  return { Recorder, Context, getUserMedia, stream, stop, close, decode, started, end, fail: () => recorder.onerror() };
}

it('checks capture, decoding (including WebKit) and recording support', () => {
  const { Context } = microphone();
  expect(voice.isVoiceRecordingSupported()).toBe(true);
  vi.stubGlobal('AudioContext', undefined);
  expect(voice.isVoiceRecordingSupported()).toBe(false);
  vi.stubGlobal('webkitAudioContext', Context);
  expect(voice.isVoiceRecordingSupported()).toBe(true);
  vi.stubGlobal('MediaRecorder', undefined);
  expect(voice.isVoiceRecordingSupported()).toBe(false);
  vi.stubGlobal('navigator', {});
  expect(voice.isVoiceRecordingSupported()).toBe(false);
});

it.each([2, 60])('finishes after %i seconds manually or automatically', async seconds => {
  const mic = microphone();
  const tick = vi.fn();
  const recorder = voice.createVoiceRecorder(tick);
  const pending = recorder.start();
  await Promise.resolve();
  expect(mic.getUserMedia).toHaveBeenCalledWith({ audio: true });
  vi.advanceTimersByTime(seconds * 1000);
  expect(tick).toHaveBeenLastCalledWith(seconds);
  if (seconds < 60) expect(await recorder.stop()).toHaveProperty('byteLength', 32044);
  expect(await pending).toHaveProperty('byteLength', 32044);
  expect(mic.stop).toHaveBeenCalledTimes(1);
  expect(mic.close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['permission', 'recording', 'decoding'])('discards audio during %s', async phase => {
  const mic = microphone();
  const recorder = voice.createVoiceRecorder();
  const pending = recorder.start();
  if (phase !== 'permission') await Promise.resolve();
  if (phase === 'decoding') {
    recorder.stop();
    await Promise.resolve();
  }
  recorder.cancel();
  expect(await pending).toBeNull();
  expect(mic.stop).toHaveBeenCalledTimes(1);
  expect(mic.started).toHaveBeenCalledTimes(phase === 'permission' ? 0 : 1);
  expect(mic.close).toHaveBeenCalledTimes(phase === 'decoding' ? 1 : 0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['NotAllowedError', 'NotFoundError', 'NotReadableError', 'AbortError'])('classifies %s', async name => {
  const mic = microphone();
  mic.getUserMedia.mockRejectedValue(new DOMException('', name));
  await expect(voice.createVoiceRecorder().start()).rejects.toMatchObject({ code: name === 'AbortError' ? 'other' : name });
  expect(mic.started).not.toHaveBeenCalled();
});

it('releases tracks on recorder failure', async () => {
  const mic = microphone();
  const pending = voice.createVoiceRecorder().start();
  await Promise.resolve();
  mic.fail();
  await expect(pending).rejects.toThrow('錄音失敗');
  expect(mic.stop).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['silence', 'corrupt'])('rejects %s and closes decoder', async kind => {
  const mic = microphone();
  if (kind === 'silence') mic.decode.mockResolvedValue(audio(16000, new Float32Array(16000)));
  else mic.decode.mockRejectedValue(new Error());
  const recorder = voice.createVoiceRecorder();
  const pending = recorder.start();
  await Promise.resolve();
  recorder.stop();
  await expect(pending).rejects.toMatchObject({ code: kind === 'silence' ? 'no_sound' : 'other' });
  expect(mic.close).toHaveBeenCalled();
  expect(mic.stop).toHaveBeenCalled();
});

it('ignores late permission denial after cancellation', async () => {
  microphone().getUserMedia.mockRejectedValue(new DOMException('', 'NotAllowedError'));
  const recorder = voice.createVoiceRecorder();
  const pending = recorder.start();
  recorder.cancel();
  await expect(pending).resolves.toBeNull();
});

it('classifies unknown device failures', async () => {
  microphone().getUserMedia.mockRejectedValue(null);
  await expect(voice.createVoiceRecorder().start()).rejects.toMatchObject({ code: 'other' });
});

it('signals permission granted immediately and enforces a deadline independent of display ticks', async () => {
  microphone();
  vi.stubGlobal('setInterval', vi.fn());
  const tick = vi.fn();
  const recorder = voice.createVoiceRecorder(tick);
  const pending = recorder.start();
  await Promise.resolve();
  expect(tick).toHaveBeenCalledWith(0);
  vi.advanceTimersByTime(60000);
  expect(tick).toHaveBeenLastCalledWith(60);
  expect(await pending).toHaveProperty('byteLength', 32044);
});

it('clears both timers synchronously while cancellation awaits onstop', async () => {
  const { Recorder } = microphone();
  let finish!: () => void;
  const stop = vi.spyOn(Recorder.prototype, 'stop').mockImplementation(function (this: InstanceType<typeof Recorder>) {
    finish = this.onstop;
  });
  const tick = vi.fn();
  const recorder = voice.createVoiceRecorder(tick);
  const pending = recorder.start();
  await Promise.resolve();
  recorder.cancel();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(61000);
  expect(tick.mock.calls).toEqual([[0]]);
  expect(stop).toHaveBeenCalledTimes(1);
  finish();
  expect(await pending).toBeNull();
});

it('discards a recording the microphone ended unexpectedly as a recording failure', async () => {
  const mic = microphone();
  const recorder = voice.createVoiceRecorder();
  const pending = recorder.start();
  await Promise.resolve();
  vi.advanceTimersByTime(3000);
  mic.end();
  await expect(pending).rejects.toMatchObject({ code: 'other' });
  expect(mic.decode).not.toHaveBeenCalled();
  expect(mic.stop).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await expect(recorder.stop()).rejects.toMatchObject({ code: 'other' });
});
