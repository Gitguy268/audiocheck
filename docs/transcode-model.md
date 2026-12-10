# Transcode model (optional)

`src/transcode.ts` runs a small classifier in the browser that tells real lossless audio from audio that went through MP3, AAC or Opus, or was upsampled from 22.05/24/32 kHz. It is a second opinion next to `findCutoff`: it also looks at what an encoder does below its cutoff, so it catches files the cutoff rule calls clean.

The app does not use it yet. This page shows how to run it and what wiring it in would take.

The model is [`Lucasgitguy-co/audiocheck-transcode`](https://huggingface.co/Lucasgitguy-co/audiocheck-transcode) (Apache-2.0, 3.4M parameters, 13.6 MB). Training code, data sources and scores: [Gitguy268/audiocheck-transcode](https://github.com/Gitguy268/audiocheck-transcode).

## What it reads

The same spectrogram `analyzeSpectrum` makes: FFT 8192, periodic Hann, power against a full-scale sine, −130 to −20 dB mapped to 0..255, the louder channel per bin. Three things differ, because the model needs them:

| | `analyzeSpectrum` | `transcodePatches` |
|---|---|---|
| Hop | spread over the whole file | 4096 samples |
| Unit | one 480×160 image per file | 512×32 patches, about 3 s each |
| Frequency rows | max of 25.6 bins | mean of 8 bins (a max hides the gaps codecs leave) |

`transcodePatches` skips patches under −60 dBFS and takes up to 8 evenly spaced from the rest. It returns `null` for sample rates other than 44.1 and 48 kHz, and for files without 3 s of sound.

## Run it

`onnxruntime-web` is already a dev dependency. Get the model:

```sh
mkdir -p public/models
curl -L -o public/models/transcode_detector.onnx \
  https://huggingface.co/Lucasgitguy-co/audiocheck-transcode/resolve/main/transcode_detector.onnx
```

```ts
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { classifyTranscode, loadTranscodeModel, transcodePatches } from "./transcode.ts";

const session = await loadTranscodeModel("models/transcode_detector.onnx", wasmUrl);
const patches = transcodePatches(channels, audio.sampleRate); // channels: Float32Array per channel
if (patches) {
  const r = await classifyTranscode(session, patches, 0.565); // threshold from the model's labels.json
  // r.pLossy 0..1, r.lossy, r.codec ("mp3_128", ...), r.codecProbs
}
```

`codec` only means something when `lossy` is true. On real lossless audio the codec head picks `aac_256` about one time in six, the pair it confuses most.

For a 5-minute stereo file on an M4 (Node 24, single-threaded WASM), the 8 patches take about 75 ms and the model about 130 ms.

## Wiring it into the app

1. **CSP** (`vite.config.ts`): the model and the `.wasm` file are fetched, and WASM has to compile. Use `connect-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'`. Both files stay same-origin, so the e2e check for foreign requests still passes.
2. **Threads:** GitHub Pages cannot send COOP/COEP headers, so keep `numThreads = 1` (the module sets it).
3. **Where:** in `checkFile` (`src/decode.ts`), next to `findCutoff`. `channels` and `audio.sampleRate` are already there. Load the session once, lazily, on the first lossless file, because the model is 13.6 MB.
4. **Verdict:** add an optional `model?: { pLossy: number; codec: string }` to `Facts` and let `judge` add a `"source"` finding for lossless containers when `pLossy` is over the threshold. `judge` stays pure, so the unit tests keep working.
5. **Dependencies and licences:** move `onnxruntime-web` from `devDependencies` to `dependencies`, so `scripts/prepare.mjs` collects its licences for `THIRD_PARTY_LICENSES.txt`. One of its packages, `guid-typescript` (ISC), ships no licence text, and `prepare.mjs` stops on that: give it the ISC text the same way fft.js gets its own. The model is Apache-2.0: name it in the credits.

## How good it is

Measured on 64 held-out tracks, each in all 8 versions (512 files), at threshold 0.565 and with 8 patches per file as above. "Cutoff rule" is `findCutoff` with `judge`'s 21 kHz line, scored per 3 s patch because that is all the test data keeps. Full numbers are on the model card.

| Version of the file | Model flags it | Cutoff rule flags it (per patch) |
|---|---|---|
| Real lossless | 1 of 64 files (0 of 28 acoustic or ambient) | 2.2% of patches |
| MP3 128 / 320 kbps | 64 / 64 and 64 / 64 | 91% / 91% |
| AAC 128 kbps | 60 of 64 | 81% |
| AAC 256 kbps | 32 of 64 | 2% |
| Opus 96 / 160 kbps | 64 / 64 and 64 / 64 | 94% / 93% |
| Upsampled from 22.05, 24 or 32 kHz | 64 of 64 | 91% |

Encoders it never saw in training, 8 test tracks each: MP3 192 CBR 8/8, Opus 128 8/8, FFmpeg AAC 192 6/8, Vorbis q6 5/8, LAME V0 4/8, Apple AAC 256 3/8. The 8 originals: 0/8 flagged.

So: a flag is strong evidence, a pass is not proof. High-bitrate AAC and LAME V0 often pass.

## Tests

`tests/unit/transcode.test.ts` checks that the patches match the Python training code (within one level) on a signal with leading silence. When `public/models/transcode_detector.onnx` exists, it also checks that onnxruntime-web gives the same probabilities as PyTorch. Without the file that test is skipped.
