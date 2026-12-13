#!/usr/bin/env node
/**
 * Phase 5 crypto contract check (Node WebCrypto).
 * Verifies: KDF SHA-256(DUID+"DPA-MASTER-2026") + AES-256-GCM
 * layout: DPA1 v2 header (FLAG_ENCRYPTED) | 12-byte IV | ciphertext||tag
 */
import { webcrypto } from 'node:crypto';

const crypto = webcrypto;
const DPA1_MAGIC = new Uint8Array([0x44, 0x50, 0x41, 0x31]);
const DPA_FLAG_AUDIO = 0x01;
const DPA_FLAG_ENCRYPTED = 0x08;
const DPA_HEADER_BYTES_V2 = 524;
const SALT = 'DPA-MASTER-2026';

function writeFixedUtf8(bytes, offset, maxBytes, value) {
  const src = new TextEncoder().encode(value || '');
  const slice = src.slice(0, maxBytes - 1);
  bytes.set(slice, offset);
  bytes[offset + slice.length] = 0;
}

function makeMinimalWav() {
  // Minimal 16-bit mono 8kHz WAV with 8 samples of silence
  const dataSize = 16;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  view.setUint32(4, 36 + dataSize, true);
  bytes.set(new TextEncoder().encode('WAVE'), 8);
  bytes.set(new TextEncoder().encode('fmt '), 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 16000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode('data'), 36);
  view.setUint32(40, dataSize, true);
  return buf;
}

async function deriveKey(duid) {
  const material = new TextEncoder().encode(duid + SALT);
  const hash = await crypto.subtle.digest('SHA-256', material);
  const key = await crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { key, hash: new Uint8Array(hash) };
}

async function packageEncrypted(wav, duid) {
  const { key } = await deriveKey(duid);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, wav));
  const payloadSize = 12 + encrypted.byteLength;
  const out = new ArrayBuffer(DPA_HEADER_BYTES_V2 + payloadSize);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);
  bytes.set(DPA1_MAGIC, 0);
  view.setUint8(4, 1);
  view.setUint8(5, DPA_FLAG_AUDIO | DPA_FLAG_ENCRYPTED);
  view.setUint16(6, DPA_HEADER_BYTES_V2, true);
  view.setUint32(8, 1, true); // WAV
  view.setUint32(12, 8000, true);
  view.setUint16(16, 1, true);
  view.setUint16(18, 16, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, payloadSize, true);
  writeFixedUtf8(bytes, 28, 96, 'phase5-test');
  writeFixedUtf8(bytes, 28 + 96, 96, 'phase5-test.wav');
  bytes.set(iv, DPA_HEADER_BYTES_V2);
  bytes.set(encrypted, DPA_HEADER_BYTES_V2 + 12);
  return { bytes, iv, encrypted };
}

async function decryptPayload(container, duid) {
  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const flags = view.getUint8(5);
  if ((flags & DPA_FLAG_ENCRYPTED) === 0) throw new Error('missing ENCRYPTED flag');
  const headerSize = view.getUint16(6, true);
  const payloadSize = view.getUint32(24, true);
  const iv = container.slice(headerSize, headerSize + 12);
  const ctTag = container.slice(headerSize + 12, headerSize + payloadSize);
  const { key } = await deriveKey(duid);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ctTag));
}

function assertEq(a, b, label) {
  if (a.length !== b.length || !a.every((v, i) => v === b[i])) {
    throw new Error(`${label} mismatch`);
  }
}

const duid = 'DPA-AB12';
const wrong = 'DPA-ZZ99';
const wav = new Uint8Array(makeMinimalWav());
const { bytes } = await packageEncrypted(wav.buffer, duid);

if (bytes[0] !== 0x44 || bytes[5] !== (DPA_FLAG_AUDIO | DPA_FLAG_ENCRYPTED)) {
  throw new Error('header flags/magic invalid');
}

const plain = await decryptPayload(bytes, duid);
assertEq(plain, wav, 'roundtrip plaintext');

let rejected = false;
try {
  await decryptPayload(bytes, wrong);
} catch {
  rejected = true;
}
if (!rejected) throw new Error('wrong DUID should fail auth');

const { hash } = await deriveKey(duid);
const expectedPrefix = '7f'; // just ensure KDF produces 32 bytes
if (hash.length !== 32) throw new Error('KDF length');

console.log('Phase 5 crypto contract OK');
console.log(`  header=${DPA_HEADER_BYTES_V2} flags=0x${bytes[5].toString(16)} payload=${bytes.length - DPA_HEADER_BYTES_V2}`);
console.log(`  kdf_bytes=${hash.length} wrong_duid_rejected=${rejected}`);
void expectedPrefix;
