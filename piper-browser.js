// Fully offline Piper TTS in the browser.
// Deps (all local, in ./vendor): onnxruntime-web 1.17.3 (ort.wasm.min.js + *.wasm),
// piper_phonemize (espeak-ng wasm, full espeak-ng-data incl. ru_dict).
// Load order in HTML: vendor/ort/ort.wasm.min.js, vendor/phonemize/piper_phonemize.js, then this file.

const PH_CFG = { pad: "_", bos: "^", eos: "$", interspersePad: true, addBos: true, addEos: true };

ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/";
ort.env.debug = true;
ort.env.logLevel = "verbose";
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

let phonemizerPromise;
function getPhonemizer() {
  return phonemizerPromise ??= (async () => {
    let out = [];
    const assetBase = "https://piper-tts.github.io/vendor/phonemize/";
    // These assets are fetched when synthesis starts, after the voice model loads.
    for (const file of ["piper_phonemize.wasm", "piper_phonemize.data"]) {
      let response;
      try {
        response = await fetch(assetBase + file, { mode: "cors" });
      } catch (error) {
        throw new Error("Voice engine download failed (" + file + "). Check internet/browser access and try again.");
      }
      if (!response.ok) throw new Error("Voice engine file unavailable (" + file + ", HTTP " + response.status + ").");
    }
    let mod;
    try {
      mod = await createPiperPhonemize({
        print: line => out.push(JSON.parse(line)),
        printErr: line => console.warn("[espeak]", line),
        locateFile: f => assetBase + f,
      });
    } catch (error) {
      throw new Error("Text-to-speech engine could not start: " + (error?.message || "unknown error"));
    }
    return {
      phonemize(texts, lang) {
        out = [];
        const rc = mod.callMain(["--espeak_data", "/espeak-ng-data", "--language", lang,
          "--input", JSON.stringify(texts.map(text => ({ text })))]);
        if (rc !== 0) throw new Error("piper_phonemize exit code " + rc);
        return out;
      },
    };
  })().catch(error => {
    phonemizerPromise = null;
    throw error;
  });
}

function phonemesToIds(phonemes, cfg) {
  const map = cfg.phoneme_id_map, ids = [], missing = new Set();
  const push = p => { const v = map[p]; if (v) { ids.push(...v); return true; } missing.add(p); return false; };
  if (PH_CFG.addBos) { push(PH_CFG.bos); if (PH_CFG.interspersePad) push(PH_CFG.pad); }
  for (const p of phonemes) if (push(p) && PH_CFG.interspersePad) push(PH_CFG.pad);
  if (PH_CFG.addEos) push(PH_CFG.eos);
  if (missing.size) console.warn("Missing phonemes", [...missing]);
  return ids;
}

async function fetchVoiceAsset(url, label, asJson = false) {
  let response;
  try {
    response = await fetch(url, { mode: "cors" });
  } catch (error) {
    throw new Error("Voice download blocked: " + label + ". Browser/network could not reach the voice host. (" + (error?.message || "fetch failed") + ")");
  }
  if (!response.ok) throw new Error(label + " download failed: HTTP " + response.status + ".");
  try {
    return asJson ? await response.json() : await response.arrayBuffer();
  } catch (error) {
    throw new Error(label + " file could not be read. Please retry on a stable internet connection.");
  }
}

async function createEngine(onnxUrl, cfgUrl) {
  // Load separately so the UI can identify which asset failed.
  const buf = await fetchVoiceAsset(onnxUrl, "voice model");
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 1024 * 1024) {
    throw new Error("Voice model file is incomplete or too small (" + (buf?.byteLength ?? 0) + " bytes).");
  }
  const cfg = await fetchVoiceAsset(cfgUrl, "voice configuration", true);
  if (!cfg || typeof cfg !== "object" || !cfg.phoneme_id_map) {
    throw new Error("Voice configuration is invalid or missing phoneme_id_map.");
  }
  let session;
  try {
    session = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
  } catch (error) {
    let detail;
    if (error && typeof error === "object") {
      const props = {};
      for (const key of Object.getOwnPropertyNames(error)) {
        try { props[key] = error[key]; } catch {}
      }
      detail = [
        "name=" + (error.name || "unknown"),
        "message=" + (error.message ?? "none"),
        "code=" + (error.code ?? "none"),
        "type=" + (error.constructor?.name || "object"),
        "extra=" + JSON.stringify(props),
        "stack=" + (error.stack || "none").split("\\n").slice(0, 4).join(" | ")
      ].join("; ");
    } else {
      detail = "thrown value type=" + typeof error + "; value=" + String(error);
    }
    throw new Error("ONNX session failed for model (" + buf.byteLength + " bytes): " + detail);
  }
  const inf = cfg.inference ?? {};
  const sampleRate = cfg.audio?.sample_rate ?? 22050;
  const lang = cfg.espeak?.voice ?? "ru";
  return {
    cfg, sampleRate,
    async infer(ids, speakerId, { noiseScale = inf.noise_scale ?? 0.667, lengthScale = inf.length_scale ?? 1, noiseW = inf.noise_w ?? 0.8 } = {}) {
      const feeds = {
        input: new ort.Tensor("int64", BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
        input_lengths: new ort.Tensor("int64", BigInt64Array.from([BigInt(ids.length)]), [1]),
        scales: new ort.Tensor("float32", Float32Array.from([noiseScale, lengthScale, noiseW]), [3]),
      };
      if (speakerId != null) feeds.sid = new ort.Tensor("int64", BigInt64Array.from([BigInt(speakerId)]), [1]);
      const { output } = await session.run(feeds);
      return output.data; // Float32Array mono
    },
    async speak(text, opts = {}) {
      const ph = await getPhonemizer();
      // piper_phonemize CLI output: { text, phonemes: [flat...], phoneme_ids: [1,0,...,2, 1,0,...,2] }
      // phoneme_ids already have bos/pad/eos and sentence boundaries; split on eos (2).
      const [{ phoneme_ids }] = ph.phonemize([text], lang);
      const eos = cfg.phoneme_id_map[PH_CFG.eos][0];
      const sentences = []; let cur = [];
      for (const id of phoneme_ids) { cur.push(id); if (id === eos) { sentences.push(cur); cur = []; } }
      if (cur.length) sentences.push(cur);
      const gap = new Float32Array(Math.round(sampleRate * (opts.sentenceSilence ?? 0.2)));
      const chunks = [];
      for (const ids of sentences) chunks.push(await this.infer(ids, opts.speakerId, opts), gap);
      const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
      let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
      return out;
    },
    dispose: () => session.release(),
  };
}

function toWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return new Blob([buf], { type: "audio/wav" });
}

function playPcm(samples, sampleRate) {
  const ctx = new AudioContext();
  const b = ctx.createBuffer(1, samples.length, sampleRate);
  b.getChannelData(0).set(samples);
  const src = ctx.createBufferSource(); src.buffer = b; src.connect(ctx.destination); src.start();
  return new Promise(r => src.onended = r);
}

window.Piper = { createEngine, getPhonemizer, phonemesToIds, toWav, playPcm };

