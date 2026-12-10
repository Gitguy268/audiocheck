import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { classifyTranscode, loadTranscodeModel, loudChunks, pickEvenly, transcodePatches, PATCH_SAMPLES, TRANSCODE_CLASSES } from "../../src/transcode.ts";

// Written by scripts/js_fixture.py in audiocheck-transcode: patches numpy made from the same signals,
// and the PyTorch logits for two real test patches.
const fixture = JSON.parse(readFileSync(new URL("./transcode-fixture.json", import.meta.url), "utf8"));
const MODEL = new URL("../../public/models/transcode_detector.onnx", import.meta.url);

/** Same formula as signal() in scripts/js_fixture.py: `lead` samples of silence, then tones and a chirp. */
function signal(rate: number, length: number, lead = 0): Float32Array[] {
  const a = new Float32Array(length);
  const b = new Float32Array(length);
  for (let i = lead; i < length; i++) {
    const t = i / rate;
    a[i] = 0.3 * Math.sin(2 * Math.PI * 440 * t) + 0.05 * Math.sin(2 * Math.PI * 15000 * t) + 0.02 * Math.sin(2 * Math.PI * (200 * t + 2000 * t * t));
    b[i] = 0.2 * Math.sin(2 * Math.PI * 1000 * t) + 0.01 * Math.sin(2 * Math.PI * 19000 * t);
  }
  return [a, b];
}

test("patches match the Python training features", () => {
  for (const [rate, want] of Object.entries(fixture.signals) as [string, { chunks: number[]; patches: string }][]) {
    const audio = signal(Number(rate), fixture.length, fixture.lead);
    assert.deepEqual(pickEvenly(loudChunks(audio), fixture.max), want.chunks);
    const got = transcodePatches(audio, Number(rate), fixture.max);
    assert.ok(got);
    const expected = Buffer.from(want.patches, "base64");
    assert.equal(got.data.length, expected.length);
    // Rounding can land on the other side of a level boundary: allow 1 step, and only rarely.
    let off = 0;
    for (let i = 0; i < expected.length; i++) {
      const d = Math.abs(got.data[i]! - expected[i]!);
      assert.ok(d <= 1, `rate ${rate} byte ${i}: ${got.data[i]} vs ${expected[i]}`);
      off += d;
    }
    assert.ok(off < expected.length * 0.001, `${off} bytes off by one`);
  }
});

test("rates, lengths and silence the model was not trained on give null", () => {
  assert.equal(transcodePatches(signal(96000, PATCH_SAMPLES), 96000), null);
  assert.equal(transcodePatches(signal(44100, PATCH_SAMPLES - 1), 44100), null);
  assert.equal(transcodePatches([new Float32Array(PATCH_SAMPLES * 2)], 44100), null);
  assert.deepEqual(pickEvenly([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 8), [0, 1, 3, 4, 6, 7, 9, 10]);
});

test("ONNX model in onnxruntime-web matches PyTorch", { skip: !existsSync(MODEL) && "model not downloaded (see docs/transcode-model.md)" }, async () => {
  const session = await loadTranscodeModel(new Uint8Array(readFileSync(MODEL)));
  const m = fixture.model;
  const data = new Uint8Array(Buffer.from(m.patches, "base64"));
  for (let i = 0; i < m.count; i++) {
    const one = { data: data.subarray(i * 512 * 32, (i + 1) * 512 * 32), count: 1 };
    const r = await classifyTranscode(session, one);
    const [b0, b1] = m.binary[i];
    assert.ok(Math.abs(r.pLossy - 1 / (1 + Math.exp(b0 - b1))) < 1e-4);
    const codec: number[] = m.codec[i];
    const exp = codec.map((v) => Math.exp(v - Math.max(...codec)));
    const sum = exp.reduce((a, b) => a + b, 0);
    TRANSCODE_CLASSES.forEach((c, j) => assert.ok(Math.abs(r.codecProbs[c] - exp[j]! / sum) < 1e-4, c));
  }
});
