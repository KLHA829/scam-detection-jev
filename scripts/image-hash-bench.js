// @ts-check
'use strict';

// Synthetic hot-table benchmark: excludes snapshot verification, media
// download and decoding. No WhatsApp session, private files or network.
const { performance } = require('node:perf_hooks');
const { IMAGE_VERSION } = require('../lib/image-candidates');
const { matchTable } = require('../lib/image-shadow');

async function benchmark(count) {
  const rows = Buffer.alloc(count * 80);
  let state = 1;
  for (let i = 0; i < count; i += 1) {
    const start = i * 80;
    rows.writeUInt32BE(i + 1, start);
    for (let j = 32; j < 64; j += 4) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      rows.writeUInt32BE(state, start + j);
    }
    rows.writeUInt32BE(i + 1, start + 64);
    rows.writeUInt16BE(320, start + 68);
    rows.writeUInt16BE(240, start + 70);
    rows[start + 72] = 1;
    rows[start + 73] = 90;
    rows.writeUInt32BE(100000, start + 76);
  }
  const q = {
    version: IMAGE_VERSION, sha256: 'ff'.repeat(32), pdq: rows.subarray(-48, -16).toString('hex'),
    quality: 90, width: 320, height: 240,
  };
  const samples = [];
  for (let i = 0; i < 60; i += 1) {
    const start = performance.now();
    const result = await matchTable(rows, q, Date.now());
    if (result.status !== 'high' || result.distance !== 0) throw new Error('Benchmark control missed');
    if (i >= 10) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({
    arch: process.arch, node: process.version, count, samples: samples.length,
    p50_ms: +samples[24].toFixed(3), p95_ms: +samples[47].toFixed(3),
    rss_bytes: process.memoryUsage().rss,
  }));
}

async function main() {
  for (const n of [1000, 100000, 250000]) await benchmark(n);
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
