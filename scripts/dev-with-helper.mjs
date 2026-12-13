#!/usr/bin/env node
/**
 * One-command local portal: starts the USB/desktop helper (port 8787)
 * alongside `ng serve` so WiFi fallback and USB-C Bridge Just Work.
 *
 * Usage: npm run dev
 */
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER_PORT = Number(process.env.DPA_INTERNAL_INGEST_PORT || 8787);
const children = [];
let shuttingDown = false;

function log(msg) {
  console.log(`[dpa-dev] ${msg}`);
}

function spawnLogged(command, args, label) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: process.env,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  children.push(child);

  const prefix = (chunk, stream) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      stream.write(`[${label}] ${line}\n`);
    }
  };

  child.stdout?.on('data', (chunk) => prefix(chunk, process.stdout));
  child.stderr?.on('data', (chunk) => prefix(chunk, process.stderr));
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    log(`${label} exited (code=${code ?? 'null'} signal=${signal ?? 'null'})`);
    shutdown(code || 1);
  });
  return child;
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

async function waitForHelper(timeoutMs = 12000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await portOpen(HELPER_PORT)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* best effort */
    }
  }
  setTimeout(() => process.exit(code), 250).unref?.();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function main() {
  log('Starting local helper + portal (one terminal)…');

  const helperAlreadyUp = await portOpen(HELPER_PORT);
  if (helperAlreadyUp) {
    log(`Helper already running on :${HELPER_PORT} — reusing it.`);
  } else {
    spawnLogged(process.execPath, ['internal-ingest-api/server.mjs'], 'helper');
    const ready = await waitForHelper();
    if (!ready) {
      log(`Helper did not open port ${HELPER_PORT}. WiFi may still work; USB-C Bridge will not.`);
    } else {
      log(`Helper ready on http://127.0.0.1:${HELPER_PORT}`);
    }
  }

  spawnLogged('npx', ['ng', 'serve', '--host', '0.0.0.0'], 'portal');
  log('Open the portal URL from the [portal] lines below. Hard-refresh after it starts.');
}

main().catch((err) => {
  console.error(err);
  shutdown(1);
});
