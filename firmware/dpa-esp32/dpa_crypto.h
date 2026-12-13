#ifndef DPA_CRYPTO_H
#define DPA_CRYPTO_H

/*
 * Phase 5 — DUID-bound AES-256-GCM for DPA1 encrypted payloads.
 *
 * Portal layout (packageWavAsDpaEncrypted):
 *   [DPA1 v2 header with DPA_FLAG_ENCRYPTED]
 *   [12-byte IV]
 *   [AES-GCM ciphertext || 16-byte tag]   // WebCrypto order
 *
 * KDF matches portal CryptoService: SHA-256(UTF-8(DUID + "DPA-MASTER-2026")).
 */

#include <Arduino.h>
#include <FS.h>
#include <SD.h>
#include <mbedtls/gcm.h>
#include <mbedtls/sha256.h>
#include "dpa_format.h"

extern String g_duid;

static const char* DPA_CRYPTO_SALT_SUFFIX = "DPA-MASTER-2026";
static const size_t DPA_GCM_IV_BYTES = 12;
static const size_t DPA_GCM_TAG_BYTES = 16;
static const char* DPA_DECRYPT_CACHE_PATH = "/cache/play_decrypt.wav";

static inline bool dpaCryptoDeriveKey(const String& duid, uint8_t outKey[32]) {
  if (duid.length() == 0) return false;
  String material = duid + DPA_CRYPTO_SALT_SUFFIX;
  mbedtls_sha256((const unsigned char*)material.c_str(), material.length(), outKey, 0);
  return true;
}

/** True when DPA1 flags request an encrypted WAV payload. */
static inline bool dpaHeaderIsEncrypted(const DpaFileHeader& header) {
  return header.valid && (header.flags & DPA_FLAG_ENCRYPTED) != 0;
}

/**
 * Decrypt an encrypted DPA1 file's WAV payload to a plaintext cache file on SD.
 * Returns true and sets outCachePath on success.
 */
static inline bool dpaDecryptToCache(const char* dpaPath, String& outCachePath) {
  outCachePath = "";
  File in = SD.open(dpaPath, FILE_READ);
  if (!in) {
    Serial.printf("[CRYPTO] open failed: %s\n", dpaPath);
    return false;
  }

  DpaFileHeader header;
  if (!dpaReadHeader(in, header) || !header.valid) {
    Serial.println("[CRYPTO] invalid DPA1 header");
    in.close();
    return false;
  }
  if (!dpaHeaderIsEncrypted(header)) {
    in.close();
    return false;
  }
  if (header.payloadSize <= DPA_GCM_IV_BYTES + DPA_GCM_TAG_BYTES) {
    Serial.println("[CRYPTO] encrypted payload too small");
    in.close();
    return false;
  }

  uint8_t key[32];
  if (!dpaCryptoDeriveKey(g_duid, key)) {
    in.close();
    return false;
  }

  in.seek(dpaPayloadOffset(header));
  uint8_t iv[DPA_GCM_IV_BYTES];
  if ((size_t)in.read(iv, DPA_GCM_IV_BYTES) != DPA_GCM_IV_BYTES) {
    Serial.println("[CRYPTO] IV read failed");
    in.close();
    return false;
  }

  const size_t ctPlusTag = header.payloadSize - DPA_GCM_IV_BYTES;
  if (ctPlusTag <= DPA_GCM_TAG_BYTES) {
    in.close();
    return false;
  }
  const size_t ctLen = ctPlusTag - DPA_GCM_TAG_BYTES;

  // Ensure /cache exists
  if (!SD.exists("/cache")) {
    SD.mkdir("/cache");
  }
  if (SD.exists(DPA_DECRYPT_CACHE_PATH)) {
    SD.remove(DPA_DECRYPT_CACHE_PATH);
  }
  File out = SD.open(DPA_DECRYPT_CACHE_PATH, FILE_WRITE);
  if (!out) {
    Serial.println("[CRYPTO] cache create failed");
    in.close();
    return false;
  }

  mbedtls_gcm_context gcm;
  mbedtls_gcm_init(&gcm);
  int rc = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key, 256);
  if (rc != 0) {
    Serial.printf("[CRYPTO] setkey fail %d\n", rc);
    mbedtls_gcm_free(&gcm);
    out.close();
    in.close();
    SD.remove(DPA_DECRYPT_CACHE_PATH);
    return false;
  }

  rc = mbedtls_gcm_starts(&gcm, MBEDTLS_GCM_DECRYPT, iv, DPA_GCM_IV_BYTES);
  if (rc != 0) {
    Serial.printf("[CRYPTO] gcm_starts fail %d\n", rc);
    mbedtls_gcm_free(&gcm);
    out.close();
    in.close();
    SD.remove(DPA_DECRYPT_CACHE_PATH);
    return false;
  }

  // Empty AAD — required ordering for mbedtls 3.x before ciphertext update
  rc = mbedtls_gcm_update_ad(&gcm, NULL, 0);
  if (rc != 0) {
    Serial.printf("[CRYPTO] gcm_update_ad fail %d\n", rc);
    mbedtls_gcm_free(&gcm);
    out.close();
    in.close();
    SD.remove(DPA_DECRYPT_CACHE_PATH);
    return false;
  }

  // Streaming decrypt
  const size_t CHUNK = 4096;
  uint8_t inBuf[CHUNK];
  uint8_t outBuf[CHUNK];
  size_t remaining = ctLen;
  while (remaining > 0) {
    size_t n = remaining > CHUNK ? CHUNK : remaining;
    if ((size_t)in.read(inBuf, n) != n) {
      Serial.println("[CRYPTO] ciphertext read short");
      mbedtls_gcm_free(&gcm);
      out.close();
      in.close();
      SD.remove(DPA_DECRYPT_CACHE_PATH);
      return false;
    }
    size_t olen = 0;
    rc = mbedtls_gcm_update(&gcm, inBuf, n, outBuf, CHUNK, &olen);
    if (rc != 0) {
      Serial.printf("[CRYPTO] gcm_update fail %d\n", rc);
      mbedtls_gcm_free(&gcm);
      out.close();
      in.close();
      SD.remove(DPA_DECRYPT_CACHE_PATH);
      return false;
    }
    if (olen > 0 && (size_t)out.write(outBuf, olen) != olen) {
      Serial.println("[CRYPTO] cache write fail");
      mbedtls_gcm_free(&gcm);
      out.close();
      in.close();
      SD.remove(DPA_DECRYPT_CACHE_PATH);
      return false;
    }
    remaining -= n;
  }

  uint8_t tag[DPA_GCM_TAG_BYTES];
  if ((size_t)in.read(tag, DPA_GCM_TAG_BYTES) != DPA_GCM_TAG_BYTES) {
    Serial.println("[CRYPTO] tag read failed");
    mbedtls_gcm_free(&gcm);
    out.close();
    in.close();
    SD.remove(DPA_DECRYPT_CACHE_PATH);
    return false;
  }

  uint8_t finalBuf[CHUNK];
  size_t finalLen = 0;
  rc = mbedtls_gcm_finish(&gcm, finalBuf, sizeof(finalBuf), &finalLen, tag, DPA_GCM_TAG_BYTES);
  if (rc != 0) {
    Serial.printf("[CRYPTO] auth/finish fail %d (wrong DUID or corrupt file)\n", rc);
    mbedtls_gcm_free(&gcm);
    out.close();
    in.close();
    SD.remove(DPA_DECRYPT_CACHE_PATH);
    return false;
  }
  if (finalLen > 0) {
    out.write(finalBuf, finalLen);
  }

  mbedtls_gcm_free(&gcm);
  out.close();
  in.close();

  outCachePath = DPA_DECRYPT_CACHE_PATH;
  Serial.printf("[CRYPTO] decrypted %s → %s (%lu ciphertext bytes)\n",
                dpaPath, DPA_DECRYPT_CACHE_PATH, (unsigned long)ctLen);
  return true;
}

#endif // DPA_CRYPTO_H
