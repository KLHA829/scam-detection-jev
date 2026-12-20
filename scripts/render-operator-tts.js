'use strict';

const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { clipDirectory, normalizeSpeechText, revision, sha256, speechKey, voice } = require('../lib/canto-tts-cache');
const { fixedOperatorPhrases } = require('../lib/operator-tts-phrases');

const render = String.raw`
import json
import os
import subprocess
import sys
from importlib.metadata import version
from pathlib import Path

from canto_tts_serve import ROOT, positive_env, speech_text, wav_synthesizer

revision, voice, clips = json.load(sys.stdin)
if version("canto-tts") != voice["sdk"]:
    raise SystemExit(f'Install canto-tts=={voice["sdk"]}')
model_dir = ROOT / Path(os.environ.get("OPERATOR_TTS_MODEL_DIR", "models/canto-tts-nano")).expanduser()
metadata = model_dir / ".cache/huggingface/download/browser_poc_manifest.json.metadata"
if not metadata.is_file() or metadata.read_text(encoding="utf-8").splitlines()[0] != revision:
    raise SystemExit("Model revision is not pinned; run scripts/download_canto_tts_model.sh")
synthesize = wav_synthesizer(model_dir, positive_env("OPERATOR_TTS_THREADS", 4), voice["maxFrames"])
out = Path(sys.argv[1])
wav = out / "speech.wav"
for clip in clips:
    wav.write_bytes(synthesize(speech_text(clip["text"])))
    subprocess.run([
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", str(wav),
        "-ac", "1", "-c:a", "libopus", "-b:a", "64k", str(out / (clip["key"] + ".ogg")),
    ], check=True)
`;

const clips = [...new Set(fixedOperatorPhrases().map(normalizeSpeechText))].map((text) => ({
  key: speechKey(text),
  text,
}));
const work = mkdtempSync(join(tmpdir(), 'operator-tts-'));
try {
  execFileSync(process.env.OPERATOR_TTS_PYTHON || 'python3', ['-c', render, work], {
    cwd: join(__dirname, '..'),
    input: JSON.stringify([revision, voice, clips]),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  mkdirSync(clipDirectory, { recursive: true });
  const files = new Set();
  const manifestClips = clips.map((clip) => {
    const file = `${clip.key}.ogg`;
    const source = join(work, file);
    const digest = sha256(readFileSync(source));
    files.add(file);
    copyFileSync(source, join(clipDirectory, file));
    return { ...clip, sha256: digest };
  });
  writeFileSync(join(clipDirectory, 'manifest.json'),
    `${JSON.stringify({ revision, voice, clips: manifestClips }, null, 2)}\n`);
  for (const file of readdirSync(clipDirectory)) {
    if (/^[a-f0-9]{64}\.ogg$/.test(file) && !files.has(file)) rmSync(join(clipDirectory, file));
  }
  console.log(`Rendered ${clips.length} operator clips.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
