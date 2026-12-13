
import { Injectable, signal, computed, inject, effect } from '@angular/core';
import { DeviceConnectionService } from './device-connection.service';
import { DeviceBridgeService } from './device-bridge.service';
import { CryptoService } from './crypto.service';
import { BLE_CMD } from './device-ble.service';
import { FirmwareStatus, Manifest, TrackRef } from '../types';
import { DEFAULT_COVER_DATA_URL } from '../default-cover';

export interface PlayerTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number; // seconds
  coverUrl: string;
  blobId: string;
}

@Injectable({
  providedIn: 'root'
})
export class PlayerService {
  private deviceService = inject(DeviceConnectionService);
  private bridge = inject(DeviceBridgeService);
  private crypto = inject(CryptoService);

  // State
  isPlaying = signal(false);
  currentTrack = signal<PlayerTrack | null>(null);
  progress = signal(0); // 0 to 100
  currentTime = signal(0);
  volume = signal(75); // 0-100 (matches firmware scale)

  // Playback Context
  sessionKey = signal<string | null>(null);
  queue = signal<PlayerTrack[]>([]);

  private timer: any;
  private wifiPollTimer: any;
  private volumeSendTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ignore remote volume while the user is dragging / recently adjusted the slider. */
  private volumeHoldUntil = 0;
  /** Ignore remote play/pause briefly after a local transport command. */
  private playbackHoldUntil = 0;
  private readonly SNIPPET_LIMIT = 30; // seconds
  private readonly VOLUME_HOLD_MS = 3000;
  private readonly VOLUME_DEBOUNCE_MS = 300;
  private readonly PLAYBACK_HOLD_MS = 4000;

  private canUseDeviceHttpControls(connection = this.deviceService.connectionStatus()): boolean {
    return connection === 'wifi'
      || (connection === 'usb' && this.bridge.usesLocalHelperHttp() && this.deviceService.wifi.isConnected());
  }

  private applyRemoteVolume(level: number | undefined) {
    if (level === undefined || !Number.isFinite(level)) return;
    if (Date.now() < this.volumeHoldUntil) return;
    this.volume.set(Math.max(0, Math.min(100, Math.round(level))));
  }

  private queueDeviceVolume(level: number) {
    if (this.volumeSendTimer) clearTimeout(this.volumeSendTimer);
    this.volumeSendTimer = setTimeout(() => {
      this.volumeSendTimer = null;
      const conn = this.deviceService.connectionStatus();
      if (!this.canUseDeviceHttpControls(conn)) return;
      // Send the latest held value once — avoids flooding ESP32 soft-AP during drag.
      void this.deviceService.wifi.setVolume(this.volume());
    }, this.VOLUME_DEBOUNCE_MS);
  }

  effectiveDuration = computed(() => {
    const track = this.currentTrack();
    if (!track) return 0;
    return this.deviceService.isSnippetMode() ? Math.min(track.duration, this.SNIPPET_LIMIT) : track.duration;
  });

  constructor() {
    // Sync player state from BLE status notifications
    effect(() => {
      const status = this.deviceService.ble.lastStatus();
      if (!status || this.deviceService.connectionStatus() !== 'bluetooth') return;

      this.isPlaying.set(status.player.playing);
      this.currentTime.set(Math.floor(status.player.posMs / 1000));
      this.applyRemoteVolume(status.audio?.volume);
      const duration = this.effectiveDuration();
      if (duration > 0) {
        this.progress.set((this.currentTime() / duration) * 100);
      }
    });

    // Sync player state from WiFi status
    effect(() => {
      const status = this.deviceService.wifi.lastStatus();
      if (!status || !this.canUseDeviceHttpControls()) return;

      // Device already playing when Fan Portal connects → show now-playing bar.
      if (status.player?.playing === true && !this.currentTrack()) {
        this.adoptDeviceNowPlaying(status);
        return;
      }

      const remotePlaying = status.player?.playing === true;
      if (Date.now() >= this.playbackHoldUntil) {
        if (this.isPlaying() !== remotePlaying) this.isPlaying.set(remotePlaying);
      } else if (remotePlaying && !this.isPlaying()) {
        this.isPlaying.set(true);
      }

      // Prefer local timer while playing — only hard-sync if we drifted >2s.
      if (Date.now() >= this.playbackHoldUntil) {
        const remoteSec = Math.floor((status.player?.posMs ?? 0) / 1000);
        if (!this.isPlaying() || Math.abs(remoteSec - this.currentTime()) > 2) {
          if (this.currentTime() !== remoteSec) this.currentTime.set(remoteSec);
        }
      }
      this.applyRemoteVolume(status.audio?.volume);
      const duration = this.effectiveDuration();
      if (duration > 0) {
        const nextProgress = Math.min(100, (this.currentTime() / duration) * 100);
        if (Math.abs(nextProgress - this.progress()) > 0.5) this.progress.set(nextProgress);
      }

      // Only re-adopt when the device actually changed tracks.
      if (remotePlaying && this.currentTrack()) {
        const fwPath = status.player?.trackId || '';
        const cur = this.currentTrack()!;
        if (fwPath && cur.blobId && fwPath !== cur.blobId) {
          this.adoptDeviceNowPlaying(status);
        }
      }
    });

    // Library may arrive after status — retry adopt once tracks exist.
    effect(() => {
      const lib = this.deviceService.deviceLibrary();
      const status = this.deviceService.wifi.lastStatus();
      if (!lib?.tracks?.length || !status?.player?.playing || this.currentTrack()) return;
      if (!this.canUseDeviceHttpControls()) return;
      this.adoptDeviceNowPlaying(status);
    });
  }

  /** Populate the Fan player bar from firmware status (already-playing connect). */
  adoptDeviceNowPlaying(status: FirmwareStatus) {
    const path = (status.player?.trackId || '').trim();
    const title = (status.player?.trackTitle || status.player?.nowPlaying || 'Now Playing').trim();
    if (!path && !title) return;

    const lib = this.deviceService.deviceLibrary();
    const match = lib?.tracks?.find((t) =>
      (!!path && (t.blobId === path || t.id.endsWith(path) || t.title === title))
      || (!!title && t.title === title)
    );
    const albumMeta = lib?.albums?.[0];
    // Prefer already-cached album art / data URL — never force a live /api/art hit mid-play.
    const cover = albumMeta?.artworkUrl
      || this.deviceService.wifi.preferredCoverArtUrl()
      || DEFAULT_COVER_DATA_URL;
    // If cover still points at live device art while playing, swap to default to protect SD.
    const safeCover = (this.deviceService.wifi.isDevicePlaying(status) && /\/api\/art(\?|$)/.test(cover))
      ? DEFAULT_COVER_DATA_URL
      : cover;
    const durationSec = match?.durationSec
      || Math.max(1, Math.round((status.player?.durationMs || 0) / 1000));
    const nextId = match?.id || path || 'device-now-playing';
    const nextTitle = match?.title || title;
    const nextBlob = path || match?.blobId || '';
    const cur = this.currentTrack();

    // Same track already shown — do not replace the object (prevents UI flash).
    if (cur && (cur.blobId === nextBlob || cur.id === nextId) && cur.title === nextTitle) {
      if (status.player?.playing === true && !this.isPlaying()) {
        this.isPlaying.set(true);
        this.startTimer();
      }
      return;
    }

    this.currentTrack.set({
      id: nextId,
      title: nextTitle,
      artist: (status.artist || '').trim() || cur?.artist || 'Artist',
      album: (status.album || '').trim() || albumMeta?.title || cur?.album || 'Album',
      duration: durationSec,
      coverUrl: cur?.coverUrl || safeCover,
      blobId: nextBlob,
    });

    if (lib?.tracks?.length && this.queue().length === 0) {
      this.queue.set(
        lib.tracks.map((t) => ({
          id: t.id,
          title: t.title,
          artist: (status.artist || '').trim() || 'Artist',
          album: (status.album || '').trim() || albumMeta?.title || 'Album',
          duration: t.durationSec,
          coverUrl: safeCover,
          blobId: t.blobId || t.id,
        }))
      );
    }

    this.currentTime.set(Math.floor((status.player?.posMs || 0) / 1000));
    const duration = this.effectiveDuration();
    if (duration > 0) {
      this.progress.set(Math.min(100, (this.currentTime() / duration) * 100));
    }
    this.applyRemoteVolume(status.audio?.volume);
    this.isPlaying.set(status.player?.playing === true);
    if (this.isPlaying()) this.startTimer();
    else this.stopTimer();
  }

  private markLocalPlaybackCommand() {
    this.playbackHoldUntil = Date.now() + this.PLAYBACK_HOLD_MS;
  }

  setQueueFromManifest(manifest: Manifest, albumInfo: { artist: string, title: string }) {
    const newQueue = manifest.tracks.map(t => ({
      id: t.trackId,
      title: t.title,
      artist: albumInfo.artist,
      album: albumInfo.title,
      duration: t.durationSec,
      coverUrl: DEFAULT_COVER_DATA_URL,
      blobId: t.blobId
    }));
    this.queue.set(newQueue);
  }

  async play(track?: PlayerTrack) {
    if (this.deviceService.isSimulationMode()) {
      this.playSimulated(track);
      return;
    }

    // Route through device transport
    const conn = this.deviceService.connectionStatus();
    if (conn === 'bluetooth') {
      if (track) {
        this.currentTrack.set(track);
        this.progress.set(0);
        this.currentTime.set(0);
      }
      await this.deviceService.ble.sendCommand(BLE_CMD.PLAY);
      this.isPlaying.set(true);
      return;
    }

    if (this.canUseDeviceHttpControls(conn)) {
      this.markLocalPlaybackCommand();
      // Cache cover + engage SD-quiet before any play command (SPI/I2S pops).
      await this.deviceService.wifi.cacheCoverDataUrl().catch(() => null);
      this.deviceService.wifi.markPlaybackQuiet();
      if (track) {
        const safeCover = this.deviceService.wifi.playbackSafeCoverUrl(track.coverUrl) || track.coverUrl;
        this.currentTrack.set({ ...track, coverUrl: safeCover || track.coverUrl });
        this.progress.set(0);
        this.currentTime.set(0);
        // Prefer path-based play (blobId / firmware file) — index select can miss
        // after library reshuffles and was a common Fan Portal “wrong track” path.
        const filePath = track.blobId || '';
        let started = false;
        if (filePath.includes('/') || /\.(wav|dpa)$/i.test(filePath)) {
          started = await this.deviceService.wifi.playFile(filePath);
        }
        if (!started) {
          const idx = this.queue().findIndex(t => t.id === track.id);
          if (idx >= 0) {
            started = await this.deviceService.wifi.selectTrack(idx);
          }
        }
        if (!started) {
          await this.deviceService.wifi.sendCommand(BLE_CMD.PLAY);
        }
        this.isPlaying.set(true);
        this.startTimer();
        return;
      }
      await this.deviceService.wifi.sendCommand(BLE_CMD.PLAY);
      this.isPlaying.set(true);
      this.startTimer();
      return;
    }

    // USB Bridge flow
    if (track) {
      this.currentTrack.set(track);
      this.progress.set(0);
      this.currentTime.set(0);
    }

    const current = this.currentTrack();
    if (!current) return;

    try {
      console.log(`[Player] Requesting Key for trackId: ${current.id}...`);
      const response = await this.bridge.requestDecryptionKey(current.id);

      if (response.aup.decision !== 'ALLOW') {
        alert(`Playback Denied by Device AUP: ${response.aup.message} (${response.aup.reasonCode})`);
        this.pause();
        return;
      }

      if (response.sessionKeyB64) {
        this.sessionKey.set(response.sessionKeyB64);
        console.log('[Player] Session Key Acquired. Starting Stream Simulation.');
        await this.simulateBlobStream(current.blobId, response.sessionKeyB64);
      } else {
        throw new Error('AUP allowed but no session key was returned.');
      }

      this.isPlaying.set(true);
      this.startTimer();

    } catch (e: any) {
        console.error('Key Request or Playback Flow Failed', e);
        alert(`Device Communication Error: ${e.message}`);
        this.pause();
    }
  }

  private async simulateBlobStream(blobId: string, sessionKey: string) {
    console.log(`[Player] Fetching encrypted blob: ${blobId}...`);
    const blobChunk = await this.bridge.readBlob(blobId, 0, 1024);
    console.log(`[Player] Received ${blobChunk.dataB64.length} base64 chars.`);

    console.log('[Player] Decrypting blob chunk in-browser...');
    const decrypted = await this.crypto.aesGcmDecrypt(blobChunk.dataB64, sessionKey);
    console.log(`[Player] SUCCESS: Decrypted ${decrypted.byteLength} bytes. Ready for AudioContext.`);
  }

  private playSimulated(track?: PlayerTrack) {
    if (track) this.currentTrack.set(track);
    if (!this.currentTrack() && this.queue().length > 0) this.currentTrack.set(this.queue()[0]);
    if (!this.currentTrack()) return;

    this.isPlaying.set(true);
    this.startTimer();
  }

  pause() {
    const conn = this.deviceService.connectionStatus();
    this.markLocalPlaybackCommand();
    if (conn === 'bluetooth') {
      this.deviceService.ble.sendCommand(BLE_CMD.PAUSE);
    } else if (this.canUseDeviceHttpControls(conn)) {
      this.deviceService.wifi.sendCommand(BLE_CMD.PAUSE);
    }

    this.isPlaying.set(false);
    this.stopTimer();
    this.stopWifiPolling();
  }

  stop() {
    const conn = this.deviceService.connectionStatus();
    this.markLocalPlaybackCommand();
    if (this.canUseDeviceHttpControls(conn)) {
      void this.deviceService.wifi.stopPlayback();
    }

    this.isPlaying.set(false);
    this.stopTimer();
    this.stopWifiPolling();
    this.currentTrack.set(null);
    this.progress.set(0);
    this.currentTime.set(0);
    this.sessionKey.set(null);
  }

  togglePlay() {
    if (this.isPlaying()) this.pause();
    else this.play(this.currentTrack()!);
  }

  next() {
    const conn = this.deviceService.connectionStatus();
    if (conn === 'bluetooth') {
      this.deviceService.ble.sendCommand(BLE_CMD.NEXT);
    } else if (this.canUseDeviceHttpControls(conn)) {
      this.deviceService.wifi.sendCommand(BLE_CMD.NEXT);
    }

    const current = this.currentTrack();
    const q = this.queue();
    if (current && q.length > 0) {
      const idx = q.findIndex(t => t.id === current.id);
      if (idx > -1 && idx < q.length - 1) this.play(q[idx + 1]);
      else this.play(q[0]);
    }
  }

  prev() {
    const conn = this.deviceService.connectionStatus();
    if (conn === 'bluetooth') {
      this.deviceService.ble.sendCommand(BLE_CMD.PREV);
    } else if (this.canUseDeviceHttpControls(conn)) {
      this.deviceService.wifi.sendCommand(BLE_CMD.PREV);
    }

    const current = this.currentTrack();
    const q = this.queue();
    if (current && q.length > 0) {
      const idx = q.findIndex(t => t.id === current.id);
      if (idx > 0) this.play(q[idx - 1]);
      else {
        this.currentTime.set(0);
        this.progress.set(0);
      }
    }
  }

  async volumeUp() {
    const newVol = Math.min(100, this.volume() + 5);
    this.volume.set(newVol);
    this.volumeHoldUntil = Date.now() + this.VOLUME_HOLD_MS;
    const conn = this.deviceService.connectionStatus();
    if (this.canUseDeviceHttpControls(conn)) {
      this.queueDeviceVolume(newVol);
    } else if (conn === 'bluetooth') {
      await this.deviceService.ble.sendCommand(BLE_CMD.VOLUME_UP);
    }
  }

  async volumeDown() {
    const newVol = Math.max(0, this.volume() - 5);
    this.volume.set(newVol);
    this.volumeHoldUntil = Date.now() + this.VOLUME_HOLD_MS;
    const conn = this.deviceService.connectionStatus();
    if (this.canUseDeviceHttpControls(conn)) {
      this.queueDeviceVolume(newVol);
    } else if (conn === 'bluetooth') {
      await this.deviceService.ble.sendCommand(BLE_CMD.VOLUME_DOWN);
    }
  }

  async setVolume(vol: number) {
    const clamped = Math.max(0, Math.min(100, Math.round(vol)));
    this.volume.set(clamped);
    this.volumeHoldUntil = Date.now() + this.VOLUME_HOLD_MS;
    const conn = this.deviceService.connectionStatus();
    if (this.canUseDeviceHttpControls(conn)) {
      this.queueDeviceVolume(clamped);
    }
  }

  /** Seek to a progress percentage (0–100). Updates local UI immediately; syncs to device when WiFi/USB helper is live. */
  async seekToPercent(percent: number) {
    const duration = this.effectiveDuration();
    if (duration <= 0) return;
    const clamped = Math.max(0, Math.min(100, percent));
    const seconds = Math.floor((clamped / 100) * duration);
    this.currentTime.set(seconds);
    this.progress.set(clamped);

    const conn = this.deviceService.connectionStatus();
    if (this.canUseDeviceHttpControls(conn)) {
      await this.deviceService.wifi.seekTo(seconds * 1000);
    }
  }

  startWifiPolling() {
    this.stopWifiPolling();
    // Connection service already polls status. Keep this spare poll very quiet while playing.
    const tickMs = () => (this.isPlaying() ? 45000 : 8000);
    const poll = async () => {
      if (!this.canUseDeviceHttpControls()) {
        this.stopWifiPolling();
        return;
      }
      try {
        const playing = this.isPlaying();
        const status = await this.deviceService.wifi.getStatus({
          maxAgeMs: playing ? 40000 : 5000,
          timeoutMs: 2500,
        });
        if (!status?.player) return;

        this.isPlaying.set(status.player.playing);
        this.currentTime.set(Math.floor((status.player.posMs ?? 0) / 1000));
        this.applyRemoteVolume(status.audio?.volume);

        const duration = this.effectiveDuration();
        if (duration > 0) {
          this.progress.set(Math.min(100, (this.currentTime() / duration) * 100));
        }

        if (status.player.trackTitle && this.currentTrack()) {
          const cur = this.currentTrack()!;
          const fwTitle = status.player.trackTitle;
          const fwPath = status.player.trackId || '';
          const curPath = cur.blobId || '';
          if (fwPath && curPath && fwPath !== curPath) {
            this.currentTrack.set({ ...cur, title: fwTitle, blobId: fwPath });
          }
        }

        if (!status.player.playing && this.isPlaying()) {
          this.isPlaying.set(false);
        }
      } catch {
        // network hiccup — keep polling
      } finally {
        if (this.wifiPollTimer !== null) {
          this.wifiPollTimer = setTimeout(() => { void poll(); }, tickMs());
        }
      }
    };
    this.wifiPollTimer = setTimeout(() => { void poll(); }, 500);
  }

  private stopWifiPolling() {
    if (this.wifiPollTimer) {
      clearTimeout(this.wifiPollTimer);
      this.wifiPollTimer = null;
    }
  }

  private startTimer() {
    this.stopTimer();
    this.timer = setInterval(() => {
      if (this.isPlaying() && this.currentTrack()) {
        const duration = this.effectiveDuration();
        if (this.currentTime() >= duration) {
            if (this.deviceService.isSnippetMode()) {
                this.pause();
                alert('Snippet Mode: Track finished. Register device to unlock full playback.');
            } else {
                this.next();
            }
            return;
        }
        this.currentTime.update(t => t + 1);
        this.progress.set((this.currentTime() / duration) * 100);
      }
    }, 1000);
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
  }
}
