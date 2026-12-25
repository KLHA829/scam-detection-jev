'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode-terminal/vendor/QRCode');
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');

const QUIET_ZONE = 4;
const DEFAULT_REFRESH_SECONDS = 5;

function normalizeRefreshSeconds(value) {
  if (value === 0) return 0;
  const seconds = Number(value);
  if (Number.isInteger(seconds) && seconds > 0) return seconds;
  return DEFAULT_REFRESH_SECONDS;
}

function renderQrSvgBody(qr) {
  const code = new QRCode(-1, QRErrorCorrectLevel.L);
  code.addData(String(qr));
  code.make();
  const count = code.getModuleCount();
  const size = count + QUIET_ZONE * 2;
  const segments = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (code.isDark(row, col)) segments.push(`M${col + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`);
    }
  }
  return {
    size,
    pathData: segments.join(''),
  };
}

function renderQrDocument(qr, { svgOnly = false, refreshSeconds = DEFAULT_REFRESH_SECONDS } = {}) {
  const { size, pathData } = renderQrSvgBody(qr);
  if (svgOnly) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="320" height="320" role="img" aria-label="WhatsApp pairing QR code" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${pathData}" fill="#000"/></svg>\n`;
  }
  const seconds = normalizeRefreshSeconds(refreshSeconds);
  const refreshMeta = seconds > 0 ? `<meta http-equiv="refresh" content="${seconds}">\n` : '';
  const svg = `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="WhatsApp pairing QR code" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${pathData}" fill="#000"/></svg>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
${refreshMeta}<title>WhatsApp QR pairing</title>
<style>
html,body{margin:0;min-height:100%;background:#fff;color:#111;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;margin:0 auto;padding:24px 16px;text-align:center}
h1{font-size:1.25rem;margin:0 0 12px}
svg{display:block;width:min(90vw,320px);height:auto;margin:0 auto 12px}
p{font-size:0.95rem;line-height:1.4;margin:6px 0}
</style>
</head>
<body>
<main>
<h1>WhatsApp QR pairing / 連結 WhatsApp</h1>
${svg}
<p>WhatsApp → Linked devices → Link a device</p>
<p>WhatsApp → 已連結裝置 → 連結裝置</p>
<p>二維碼會自動更新（大約每 20 秒）；掃描完成後可以關閉呢頁。</p>
<p>This page refreshes automatically (WhatsApp updates the QR code about every 20 seconds); you can close it once linked.</p>
</main>
</body>
</html>
`;
}

function writeQrFile(qr, outPath) {
  const target = String(outPath || '').trim();
  if (!target) throw new Error('WA_QR_OUT_PATH is empty');
  const document = renderQrDocument(qr, { svgOnly: /\.svg$/i.test(target) });
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.qr-pairing-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, document, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, target);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function removeQrFile(outPath) {
  const target = String(outPath || '').trim();
  if (!target) return;
  fs.rmSync(target, { force: true });
}

module.exports = { renderQrDocument, writeQrFile, removeQrFile };
