// @pipeline voice-input
/**
 * The recording as the bridge takes it (backend/src/speech/schema.ts): 16 kHz, mono, 16-bit PCM WAV, base64.
 * The browser records in its own format (MediaRecorder: WebM/Opus or MP4/AAC); toWav() decodes that and resamples
 * it to 16 kHz mono with the Web Audio API, and encodeWav() writes the WAV bytes. Nothing here leaves the page.
 */
import { VOICE_SAMPLE_RATE } from "@paws/core/voice";

/** 16-bit PCM WAV of mono samples in [-1, 1] (anything outside is clipped). */
export function encodeWav(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): Uint8Array {
  const data = samples.length * 2;
  const out = new DataView(new ArrayBuffer(44 + data));
  const text = (at: number, s: string) => [...s].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  out.setUint32(4, 36 + data, true);
  text(8, "WAVE");
  text(12, "fmt ");
  out.setUint32(16, 16, true); // fmt chunk size
  out.setUint16(20, 1, true); // PCM
  out.setUint16(22, 1, true); // mono
  out.setUint32(24, sampleRate, true);
  out.setUint32(28, sampleRate * 2, true); // byte rate
  out.setUint16(32, 2, true); // block align
  out.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  out.setUint32(40, data, true);
  samples.forEach((s, i) => {
    const v = Math.max(-1, Math.min(1, s));
    out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  });
  return new Uint8Array(out.buffer);
}

/** Base64 of bytes, in chunks (spreading a large array into String.fromCharCode overflows the stack). */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A MediaRecorder blob → 16 kHz mono WAV, with the browser's own decoder and resampler (OfflineAudioContext mixes down to mono). */
export async function toWav(blob: Blob): Promise<Uint8Array> {
  const ctx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    void ctx.close();
  }
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE)), VOICE_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  return encodeWav((await offline.startRendering()).getChannelData(0));
}
