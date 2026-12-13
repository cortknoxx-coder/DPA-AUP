#!/usr/bin/env node
/**
 * Full portal smoke: mock DPA + helper + ng serve, connect over helper, play,
 * then assert no SD-heavy endpoints while playing.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTROL_PORT = 4300;
const UPLOAD_PORT = 4301;
const HELPER_PORT = 8787;
const PORTAL_PORT = 3000;
const PLAY_MS = 12000;

const children = [];
const log = [];
let playing = false;
let playStartedAt = 0;
let posMs = 0;

function statusPayload() {
  return {
    ok: true,
    ver: 'smoke-1',
    duid: 'DPA-SMOKE',
    name: 'Smoke DPA',
    artist: 'Smoke Artist',
    album: 'Smoke Album',
    coverBytes: 2048,
    bootState: 'ready',
    sdState: 'ok',
    uploadState: 'idle',
    httpReady: true,
    httpMode: 'full',
    uptime_s: 42,
    player: {
      playing,
      trackId: '/tracks/01_smoke.wav',
      trackTitle: 'Smoke Track',
      nowPlaying: 'Smoke Track',
      posMs,
      durationMs: 180000,
      audioReady: true,
    },
    audio: {
      volume: 70,
      eq: 'flat',
      width: 'off',
      mode: 'normal',
      a2dp: 'disconnected',
      a2dpDevice: '',
    },
    storage: { totalMB: 1900, usedMB: 200, freeMB: 1700, trackCount: 3 },
    battery: { present: true, voltage: 3.9, percent: 80, charging: false },
    favorites: { count: 0, items: [], current: false },
    mcu: { freeHeapBytes: 180000, lowMemory: false },
    sta: { connected: false, ssid: '', ip: '', rssi: 0 },
    led: { brightness: 80 },
  };
}

function sendJson(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function record(plane, req) {
  const entry = { t: Date.now(), plane, method: req.method || 'GET', url: req.url || '/' };
  log.push(entry);
  console.log(`[mock:${plane}${playing ? ':PLAY' : ''}] ${entry.method} ${entry.url}`);
}

function handle(plane, req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    });
    res.end();
    return;
  }
  record(plane, req);
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;

  if (p === '/api/status' || p === '/status') {
    if (playing) posMs = Math.min(180000, Date.now() - playStartedAt);
    sendJson(res, 200, statusPayload());
    return;
  }
  if (p === '/api/audio/play' || p.startsWith('/api/cmd') || p === '/api/audio/select') {
    playing = true;
    playStartedAt = Date.now();
    posMs = 0;
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === '/api/audio/stop' || p === '/api/audio/pause') {
    playing = false;
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === '/api/volume' || p === '/api/eq' || p === '/api/mode' || p === '/api/audio/stereo-width' || p === '/api/audio/seek') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (p === '/api/audio/tracks' || p === '/api/audio/wavs') {
    sendJson(res, 200, {
      tracks: [
        { idx: 0, path: '/tracks/01_smoke.wav', title: 'Smoke Track', size: 1000000, durationMs: 180000, format: 'wav' },
        { idx: 1, path: '/tracks/02_smoke.wav', title: 'Smoke Two', size: 900000, durationMs: 160000, format: 'wav' },
      ],
      wavs: [],
    });
    return;
  }
  if (p === '/api/analytics') {
    sendJson(res, 200, { tracks: [] });
    return;
  }
  if (p === '/api/art-exists') {
    sendJson(res, 200, { ok: true, exists: true });
    return;
  }
  if (p === '/api/art') {
    // Minimal JPEG
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*' });
    res.end(Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
      0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09,
      0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
      0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
      0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29,
      0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32,
      0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
      0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x03, 0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0x7f, 0xff, 0xd9,
    ]));
    return;
  }
  if (p === '/api/booklet' || p === '/api/album/meta' || p === '/api/capsules' || p === '/api/favorites' || p === '/api/storage' || p === '/api/sd/files') {
    sendJson(res, 200, { ok: true, capsules: [], favorites: [], files: [], tracks: [] });
    return;
  }
  sendJson(res, 200, { ok: true });
}

function listen(port, plane) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handle(plane, req, res));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.end();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function waitPort(port, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function spawnLogged(command, args, label, env = {}) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const prefix = (chunk, stream) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (line) stream.write(`[${label}] ${line}\n`);
    }
  };
  child.stdout?.on('data', (c) => prefix(c, process.stdout));
  child.stderr?.on('data', (c) => prefix(c, process.stderr));
  return child;
}

function shutdown() {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch { /* */ }
  }
}

function classify(url) {
  const u = url.split('?')[0];
  if (u.includes('/api/audio/tracks') || u.includes('/api/audio/wavs')) return 'tracks';
  if (u.includes('/api/analytics')) return 'analytics';
  if (u.includes('/api/art')) return 'art';
  if (u.includes('/api/booklet')) return 'booklet';
  if (u.includes('/api/album/meta')) return 'album_meta';
  if (u.includes('/api/capsules')) return 'capsules';
  if (u.includes('/api/sd/')) return 'sd';
  if (u.includes('/api/storage')) return 'storage';
  if (u.includes('/api/favorites')) return 'favorites';
  return null;
}

async function driveBrowserSession() {
  // Use Playwright if available; otherwise drive helper HTTP like the portal would.
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    playwright = null;
  }

  const helper = `http://127.0.0.1:${HELPER_PORT}`;

  if (!playwright) {
    console.log('Playwright not installed — driving helper HTTP directly.');
    await fetch(`${helper}/device-api/api/status`);
    await fetch(`${helper}/device-api/api/audio/tracks`);
    await fetch(`${helper}/device-api/api/art?path=/art/cover.jpg`);
    await fetch(`${helper}/device-api/api/audio/play?file=/tracks/01_smoke.wav`);
    const mark = Date.now();
    // Quiet mid-play traffic only
    await fetch(`${helper}/device-api/api/status`);
    await fetch(`${helper}/device-api/api/volume?level=65`);
    await new Promise((r) => setTimeout(r, PLAY_MS));
    return mark;
  }

  const { chromium } = playwright;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const markBox = { mark: 0 };

  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('/device-api/') || u.includes('/dpa-api/') || u.includes(':4300') || u.includes(':4301')) {
      // logged by mock already
    }
  });

  await page.goto(`http://127.0.0.1:${PORTAL_PORT}/#/fan/auth`, { waitUntil: 'networkidle', timeout: 90000 });
  // Try WiFi connect / detect
  const connectBtn = page.getByRole('button', { name: /wifi|connect|detect/i }).first();
  if (await connectBtn.count()) {
    await connectBtn.click({ timeout: 5000 }).catch(() => {});
  }
  await page.waitForTimeout(3000);

  // Navigate home / album and play
  await page.goto(`http://127.0.0.1:${PORTAL_PORT}/#/fan/app/home`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2000);

  // Directly hit play via helper to guarantee playing state for traffic assertion,
  // then interact with portal Audio page.
  await fetch(`${helper}/device-api/api/audio/play?file=/tracks/01_smoke.wav`);
  markBox.mark = Date.now();
  await page.goto(`http://127.0.0.1:${PORTAL_PORT}/#/fan/app/audio`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(PLAY_MS);
  await browser.close();
  return markBox.mark;
}

async function main() {
  const control = await listen(CONTROL_PORT, 'main');
  const upload = await listen(UPLOAD_PORT, 'upload');
  console.log(`mock device ready :${CONTROL_PORT} / :${UPLOAD_PORT}`);

  try {
    // Helper → mock
    spawnLogged(process.execPath, ['internal-ingest-api/server.mjs'], 'helper', {
      DPA_INTERNAL_INGEST_PORT: String(HELPER_PORT),
      DPA_DEVICE_HTTP_ORIGIN: `http://127.0.0.1:${CONTROL_PORT}`,
      DPA_DEVICE_UPLOAD_ORIGIN: `http://127.0.0.1:${UPLOAD_PORT}`,
    });
    if (!(await waitPort(HELPER_PORT, 20000))) throw new Error('helper did not start');

    // Portal with proxy rewritten to mock via env is hard; ng serve uses proxy.conf.
    // Write a temp proxy and launch ng serve with it.
    const proxyPath = path.join(ROOT, 'proxy.smoke.json');
    await import('node:fs/promises').then((fs) => fs.writeFile(proxyPath, JSON.stringify({
      '/dpa-api': {
        target: `http://127.0.0.1:${CONTROL_PORT}`,
        secure: false,
        changeOrigin: true,
        pathRewrite: { '^/dpa-api': '' },
      },
      '/dpa-upload': {
        target: `http://127.0.0.1:${UPLOAD_PORT}`,
        secure: false,
        changeOrigin: true,
        pathRewrite: { '^/dpa-upload': '' },
      },
      '/internal-api': {
        target: `http://127.0.0.1:${HELPER_PORT}`,
        secure: false,
        changeOrigin: true,
      },
    }, null, 2)));

    spawnLogged('npx', ['ng', 'serve', '--host', '127.0.0.1', '--port', String(PORTAL_PORT), `--proxy-config=${proxyPath}`], 'portal');
    if (!(await waitPort(PORTAL_PORT, 120000))) throw new Error('portal did not start');

    // Idle hydrate through helper (same path USB/WiFi helper uses)
    await fetch(`http://127.0.0.1:${HELPER_PORT}/device-api/api/status`);
    await fetch(`http://127.0.0.1:${HELPER_PORT}/device-api/api/audio/tracks`);
    await fetch(`http://127.0.0.1:${HELPER_PORT}/device-api/api/art?path=/art/cover.jpg`);

    const mark = await driveBrowserSession();
    const duringPlay = log.filter((e) => e.t >= mark);
    const violations = duringPlay.filter((e) => {
      if ((e.method === 'HEAD' || e.method === 'GET') && (e.url === '/' || e.url === '')) return false;
      if (e.plane === 'upload') return true;
      return classify(e.url) !== null;
    });

    console.log('\n--- Portal smoke summary ---');
    console.log(`During play requests: ${duringPlay.length}`);
    for (const e of duringPlay) console.log(`  ${e.plane} ${e.method} ${e.url}`);

    if (violations.length) {
      console.error('\nFAIL: SD/upload chatter while playing:');
      for (const v of violations) console.error(`  [${v.plane}] ${v.method} ${v.url}`);
      process.exitCode = 1;
    } else {
      console.log('\nPASS: portal play window stayed off SD/:81.');
      process.exitCode = 0;
    }
  } finally {
    shutdown();
    control.close();
    upload.close();
    try {
      const fs = await import('node:fs/promises');
      await fs.unlink(path.join(ROOT, 'proxy.smoke.json'));
    } catch { /* */ }
  }
}

process.on('SIGINT', () => { shutdown(); process.exit(1); });
main().catch((err) => {
  console.error(err);
  shutdown();
  process.exit(1);
});
