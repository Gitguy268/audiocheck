// Optional model check: a small ONNX classifier (audiocheck-transcode, Apache-2.0, on Hugging Face) that
// tells a real lossless file from one that went through MP3, AAC or Opus, or was upsampled.
// Not used by the app yet. docs/transcode-model.md explains how to wire it in.
import FFT from "fft.js";
import type { InferenceSession } from "onnxruntime-web";

/** Same FFT, window and dB scale as analyzeSpectrum; fixed hop, 32 frames per patch, bins mean-pooled by 8. */
export const PATCH = { fft: 8192, hop: 4096, frames: 32, pool: 8, rows: 512, db: [-130, -20] } as const;
export const PATCH_SAMPLES = PATCH.fft + (PATCH.frames - 1) * PATCH.hop;
const STRIDE = PATCH.frames * PATCH.hop;
const SILENT_DB = -60;
export const TRANSCODE_RATES: readonly number[] = [44100, 48000];
export const TRANSCODE_CLASSES = ["lossless", "mp3_128", "mp3_320", "aac_128", "aac_256", "opus_96", "opus_160", "upsampled"] as const;
export type TranscodeClass = (typeof TRANSCODE_CLASSES)[number];

export interface Patches {
  /** count x 512 x 32 bytes; per patch row-major, row 0 the lowest frequency, like the training data. */
  data: Uint8Array;
  count: number;
}

export interface TranscodeResult {
  /** Probability that the audio went through a lossy codec or an upsampler, averaged over the patches. */
  pLossy: number;
  lossy: boolean;
  /** Most likely class from the mean codec logits. */
  codec: TranscodeClass;
  codecProbs: Record<TranscodeClass, number>;
  patches: number;
}

/** Up to `max` evenly spaced entries of `ids`: the rule the model was evaluated with. */
export function pickEvenly(ids: readonly number[], max: number): number[] {
  if (ids.length <= max) return [...ids];
  if (max === 1) return [ids[ids.length >> 1]!];
  return [...new Set(Array.from({ length: max }, (_, i) => Math.round((i * (ids.length - 1)) / (max - 1))))].map((i) => ids[i]!);
}

/** Patch indices whose audio is above -60 dBFS: the model never saw silence or fades in training. */
export function loudChunks(channels: readonly Float32Array[]): number[] {
  const length = channels[0]?.length ?? 0;
  const n = length < PATCH_SAMPLES ? 0 : Math.floor((length - PATCH_SAMPLES) / STRIDE) + 1;
  const ids: number[] = [];
  for (let c = 0; c < n; c++) {
    let ms = 0;
    for (const ch of channels) {
      let sum = 0;
      for (let i = c * STRIDE; i < c * STRIDE + PATCH_SAMPLES; i++) sum += ch[i]! ** 2;
      ms += sum / PATCH_SAMPLES / channels.length;
    }
    if (10 * Math.log10(ms + 1e-24) > SILENT_DB) ids.push(c);
  }
  return ids;
}

/** Model input from decoded audio: up to `max` loud patches. Null for rates the model was not trained on, or no loud 3 s. */
export function transcodePatches(channels: readonly Float32Array[], sampleRate: number, max = 8): Patches | null {
  if (!TRANSCODE_RATES.includes(sampleRate) || channels.length === 0) return null;
  const chunks = pickEvenly(loudChunks(channels), max);
  if (chunks.length === 0) return null;
  const { fft: n, hop, frames, pool, rows } = PATCH;
  const half = n / 2;
  const fft = new FFT(n);
  const window = new Float64Array(n);
  for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  const input = new Float64Array(n);
  const out = new Float64Array(2 * n);
  const power = new Float64Array(half);
  const full = (n / 4) ** 2;
  const [lo, hi] = PATCH.db;
  const data = new Uint8Array(chunks.length * rows * frames);

  chunks.forEach((c, p) => {
    for (let f = 0; f < frames; f++) {
      const start = c * STRIDE + f * hop;
      power.fill(0);
      for (const ch of channels) {
        for (let i = 0; i < n; i++) input[i] = (ch[start + i] ?? 0) * window[i]!;
        fft.realTransform(out, input);
        for (let k = 0; k < half; k++) {
          const v = out[2 * k]! ** 2 + out[2 * k + 1]! ** 2;
          if (v > power[k]!) power[k] = v;
        }
      }
      for (let r = 0; r < rows; r++) {
        let s = 0;
        for (let k = r * pool; k < (r + 1) * pool; k++) s += power[k]!;
        const db = 10 * Math.log10(s / pool / full + 1e-20);
        data[(p * rows + r) * frames + f] = Math.max(0, Math.min(255, Math.round(((db - lo) / (hi - lo)) * 255)));
      }
    }
  });
  return { data, count: chunks.length };
}

/**
 * Loads the model with onnxruntime-web's single-threaded WASM backend (GitHub Pages cannot send the
 * headers threads need). Pass `wasmUrl` to self-host the .wasm file, e.g. from
 * `import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"`.
 */
export async function loadTranscodeModel(model: string | Uint8Array, wasmUrl?: string): Promise<InferenceSession> {
  const ort = await import("onnxruntime-web/wasm");
  ort.env.wasm.numThreads = 1;
  if (wasmUrl) ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  // typeof narrows the overload: create() takes a URL or the model bytes
  return typeof model === "string"
    ? ort.InferenceSession.create(model, { executionProviders: ["wasm"] })
    : ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
}

/**
 * Runs all patches as one batch and averages over them. Pass the `threshold` from the model's labels.json
 * (tuned on whole files for few false positives). `codec` only means something when `lossy` is true: real
 * lossless audio often looks most like AAC 256 to the codec head.
 */
export async function classifyTranscode(session: InferenceSession, patches: Patches, threshold = 0.5): Promise<TranscodeResult> {
  const ort = await import("onnxruntime-web/wasm");
  const size = PATCH.rows * PATCH.frames;
  const x = new Float32Array(patches.count * size);
  for (let i = 0; i < x.length; i++) x[i] = patches.data[i]! / 255;
  const out = await session.run({ patches: new ort.Tensor("float32", x, [patches.count, 1, PATCH.rows, PATCH.frames]) });
  const bin = out["binary_logits"]!.data as Float32Array;
  const codec = out["codec_logits"]!.data as Float32Array;
  const k = TRANSCODE_CLASSES.length;
  let pLossy = 0;
  const mean = new Float64Array(k);
  for (let b = 0; b < patches.count; b++) {
    pLossy += 1 / (1 + Math.exp(bin[2 * b]! - bin[2 * b + 1]!)) / patches.count;
    for (let j = 0; j < k; j++) mean[j]! += codec[b * k + j]! / patches.count;
  }
  const top = Math.max(...mean);
  const exp = Array.from(mean, (v) => Math.exp(v - top));
  const sum = exp.reduce((a, b) => a + b, 0);
  const codecProbs = Object.fromEntries(TRANSCODE_CLASSES.map((c, j) => [c, exp[j]! / sum])) as Record<TranscodeClass, number>;
  const best = TRANSCODE_CLASSES[exp.indexOf(Math.max(...exp))]!;
  return { pLossy, lossy: pLossy > threshold, codec: best, codecProbs, patches: patches.count };
}
