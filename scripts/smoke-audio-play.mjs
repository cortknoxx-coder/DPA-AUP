#!/usr/bin/env node
/**
 * Audio quiet-while-playing smoke test.
 *
 * Spins a mock DPA (control :4300, upload :4301), drives a play session,
 * then asserts the portal-style mid-play traffic does NOT touch SD-heavy
 * endpoints (:81, tracks list, analytics, art, booklet, capsules).
 *
 * Usage: node scripts/smoke-audio-play.mjs
 */
import http from 'node:http';

const CONTROL_PORT = 4300;
const UPLOAD_PORT = 4301;
const PLAY_WINDOW_MS = 8000;

/** @type {{ t: number, plane: string, method: string, url: string }[]} */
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
    coverBytes: 12345,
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
  };
}

function record(plane, req) {
  const entry = {
    t: Date.now(),
    plane,
    method: req.method || 'GET',
    url: req.url || '/',
  };
  log.push(entry);
  const mark = playing ? 'PLAY' : 'idle';
  console.log(`[${mark}][${plane}] ${entry.method} ${entry.url}`);
}

function sendJson(res, code, body) {
  const raw = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

function handle(plane, req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    res.end();
    return;
  }

  record(plane, req);
  const url = new URL(req.url || '/', `http://127.0.0.1`);
  const path = url.pathname;

  if (path === '/api/status' || path === '/status') {
    if (playing) posMs = Math.min(180000, Date.now() - playStartedAt);
    sendJson(res, 200, statusPayload());
    return;
  }

  if (path === '/api/audio/play' || path === '/api/cmd') {
    playing = true;
    playStartedAt = Date.now();
    posMs = 0;
    sendJson(res, 200, { ok: true, playing: true });
    return;
  }

  if (path === '/api/audio/stop' || path === '/api/audio/pause') {
    playing = false;
    sendJson(res, 200, { ok: true, playing: false });
    return;
  }

  if (path === '/api/volume' || path === '/api/eq' || path === '/api/mode' || path === '/api/audio/stereo-width') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === '/api/audio/tracks' || path === '/api/audio/wavs') {
    sendJson(res, 200, {
      tracks: [
        { idx: 0, path: '/tracks/01_smoke.wav', title: 'Smoke Track', size: 1_000_000, durationMs: 180000 },
        { idx: 1, path: '/tracks/02_smoke.wav', title: 'Smoke Two', size: 900_000, durationMs: 160000 },
        { idx: 2, path: '/tracks/03_smoke.wav', title: 'Smoke Three', size: 800_000, durationMs: 140000 },
      ],
      wavs: [],
    });
    return;
  }

  if (path === '/api/analytics') {
    sendJson(res, 200, { tracks: [{ idx: 0, path: '/tracks/01_smoke.wav', plays: 1, skips: 0, listenMs: 1000, rating: 0 }] });
    return;
  }

  if (path === '/api/art' || path === '/api/art-exists') {
    if (path === '/api/art-exists') {
      sendJson(res, 200, { ok: true, exists: true });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    // Tiny invalid jpeg bytes — browsers may fail decode; for request logging that is fine.
    res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return;
  }

  if (path === '/api/booklet' || path === '/api/album/meta' || path === '/api/capsules' || path === '/api/storage' || path === '/api/favorites' || path === '/api/sd/files') {
    sendJson(res, 200, { ok: true, capsules: [], favorites: [], booklet: {}, meta: {}, files: [] });
    return;
  }

  sendJson(res, 200, { ok: true });
}

function listen(port, plane) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => handle(plane, req, res));
    server.listen(port, '127.0.0.1', () => {
      console.log(`mock ${plane} on http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}

async function fetchOk(url) {
  const res = await fetch(url);
  return res.ok;
}

async function drivePortalLikeSession() {
  const main = `http://127.0.0.1:${CONTROL_PORT}`;
  const upload = `http://127.0.0.1:${UPLOAD_PORT}`;

  // Connect / hydrate (idle — SD reads allowed)
  await fetchOk(`${main}/api/status`);
  await fetchOk(`${main}/api/audio/tracks`);
  await fetchOk(`${main}/api/art?path=/art/cover.jpg`);
  await fetchOk(`${main}/api/booklet`);
  await fetchOk(`${main}/api/album/meta`);
  await fetchOk(`${main}/api/analytics`);

  // Start playback
  await fetchOk(`${main}/api/audio/play?file=/tracks/01_smoke.wav`);
  const midPlayMark = Date.now();

  // What a quiet portal may still do while playing:
  await fetchOk(`${main}/api/status`);
  await fetchOk(`${main}/api/volume?level=72`);
  await fetchOk(`${main}/api/eq?preset=hip_hop`);
  await new Promise((r) => setTimeout(r, 500));
  await fetchOk(`${main}/api/status`);

  // Intentionally NOT calling SD-heavy endpoints here — the assertion below
  // fails if anything during PLAY_WINDOW hit them (including accidental reuse).
  await new Promise((r) => setTimeout(r, PLAY_WINDOW_MS));

  // Also verify upload plane stays quiet (simulate a buggy poller probing :81)
  // by checking our log stays clean — we do not call upload ourselves.

  return midPlayMark;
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

async function main() {
  const control = await listen(CONTROL_PORT, 'main');
  const upload = await listen(UPLOAD_PORT, 'upload');

  try {
    const midPlayMark = await drivePortalLikeSession();
    const duringPlay = log.filter((e) => e.t >= midPlayMark);
    const violations = duringPlay.filter((e) => {
      // Ignore bare health probes (HEAD /) from port scanners / tooling.
      if ((e.method === 'HEAD' || e.method === 'GET') && (e.url === '/' || e.url === '')) return false;
      if (e.plane === 'upload') return true;
      const kind = classify(e.url);
      return kind !== null;
    });

    console.log('\n--- Smoke summary ---');
    console.log(`Total requests: ${log.length}`);
    console.log(`During play: ${duringPlay.length}`);
    for (const e of duringPlay) {
      console.log(`  ${e.plane} ${e.method} ${e.url}`);
    }

    if (violations.length) {
      console.error('\nFAIL: SD/upload chatter while playing:');
      for (const v of violations) {
        console.error(`  [${v.plane}] ${v.method} ${v.url}`);
      }
      process.exitCode = 1;
    } else {
      console.log('\nPASS: no SD-heavy or :81 traffic while playing.');
      process.exitCode = 0;
    }
  } finally {
    control.close();
    upload.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
