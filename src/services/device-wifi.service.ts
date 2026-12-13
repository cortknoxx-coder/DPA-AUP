
import { Injectable, inject, signal } from '@angular/core';
import {
  FirmwareStatus,
  Theme,
  DcnpEventType,
  DeviceTrack,
  StorageStatus,
  A2dpDevice,
  A2dpState,
  PlaybackMode,
  EqPreset,
  AudioWidthMode,
  DeviceAudioPresentation,
  DeviceThemePresentation,
  DeviceCapsuleRecord,
  DeviceBookletPayload,
  DeviceAlbumMetaPayload,
  LedPattern,
} from '../types';
import {
  normalizeDeviceAlbumMetaPayload,
  normalizeDeviceBookletPayload,
  normalizeDeviceCapsuleRecord,
} from './device-content.utils';
import {
  DPA_LOCAL_HELPER_ORIGIN,
  readDeviceTunnelOverride,
  readDeviceUploadTunnelOverride,
} from '../dpa-device-http';
import { dpaInternalApiBaseUrl } from '../dpa-internal-api-base';
import { CryptoService } from './crypto.service';

const DEFAULT_DEVICE_IP = '192.168.4.1';
const DEVICE_IP_KEY = 'dpa_device_ip';

// When running on localhost, prefer same-origin `/dpa-api` (ng serve proxy).
// If that proxy is missing (e.g. IDE preview on :63351), fall through to the
// local USB/desktop helper's `/device-api` — same path USB-C Bridge already uses.
const IS_DEV_PROXY = typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
const DEV_API_BASE = '/dpa-api';       // proxied → http://192.168.4.1/api
const DEV_UPLOAD_BASE = '/dpa-upload'; // proxied → http://192.168.4.1:81
const HELPER_API_BASE = `${DPA_LOCAL_HELPER_ORIGIN}/device-api`;
const HELPER_UPLOAD_BASE = `${DPA_LOCAL_HELPER_ORIGIN}/device-upload`;
const STATUS_CACHE_WINDOW_MS = 2500;
const STATUS_RATE_LIMIT_BACKOFF_MS = 5000;
const STATUS_STALE_FALLBACK_MS = 12000;
const STATUS_UPLOAD_FALLBACK_MS = 15000;
const MAIN_CONTROL_PLANE_BACKOFF_MS = 15000;

function imageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 32) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  return null;
}

export interface WifiNetwork {
  ssid: string;
  rssi: number;
  open: boolean;
}

export interface WifiStatus {
  ap: { ssid: string; ip: string; clients: number };
  sta: { connected: boolean; ssid: string; ip: string; rssi: number; joinPending?: boolean };
}

export type LedPreviewMode = 'idle' | 'playback' | 'charging';

export interface LedPreviewParams {
  color?: string;
  pattern?: string;
  brightness?: number;
  gradEnd?: string;
}

const KNOWN_EQ_PRESETS: readonly EqPreset[] = ['flat', 'dpa_signature', 'hip_hop', 'pop', 'vocal', 'custom'];
const KNOWN_AUDIO_WIDTH_MODES: readonly AudioWidthMode[] = ['off', 'enhanced'];
const KNOWN_PLAYBACK_MODES: readonly PlaybackMode[] = ['normal', 'repeat_one'];
const KNOWN_A2DP_STATES: readonly A2dpState[] = ['disconnected', 'connecting', 'connected', 'playing'];
const KNOWN_LED_PATTERNS: ReadonlySet<LedPattern> = new Set<LedPattern>([
  'off', 'solid', 'breathing', 'pulse',
  'comet', 'rainbow', 'fire', 'sparkle',
  'wave', 'dual_comet', 'meteor', 'theater', 'bounce',
  'audio_pulse', 'audio_bass', 'audio_beat', 'audio_comet',
  'audio_vu', 'vu_classic', 'vu_fill', 'vu_peak',
  'vu_split', 'vu_bass', 'vu_energy',
  'chase_fwd', 'chase_rev', 'heartbeat', 'fade_out',
]);

@Injectable({ providedIn: 'root' })
export class DeviceWifiService {
  private cryptoService = inject(CryptoService);
  private baseUrl = IS_DEV_PROXY ? DEV_API_BASE : `http://${DEFAULT_DEVICE_IP}`;
  private isAdminUnlocked = false;
  private uploadQueue: Promise<unknown> = Promise.resolve();
  private statusRequest: Promise<FirmwareStatus | null> | null = null;
  private lastStatusAt = 0;
  private preferredStatusPlane: 'main' | 'upload' = 'main';
  private uploadStatusFallbackUntil = 0;
  private statusRateLimitedUntil = 0;
  private mainControlPlaneUnavailableUntil = 0;
  private hostedHelperAvailability: { ok: boolean; checkedAt: number } | null = null;
  private coverPathCache: { key: string; path: string | null; checkedAt: number } | null = null;
  /** Last cover path that verified OK — never wipe this on a failed probe during play. */
  private lastKnownGoodCoverPath: string | null = null;
  /** In-memory cover data URL so Fan UI never re-hits /api/art mid-play (SD pops). */
  private lastCoverDataUrl: string | null = null;
  /** In-memory cover for <img>. One idle fetch, then no more SD art reads. */
  coverDataUrl = signal('');
  private coverFetch: Promise<string | null> | null = null;
  /** Locked after a successful probe so WiFi keeps using the plane that worked. */
  private activeControlBase: string | null = null;
  private activeUploadBase: string | null = null;

  isConnected = signal(false);
  lastStatus = signal<FirmwareStatus | null>(null);
  deviceIp = signal(DEFAULT_DEVICE_IP);
  staConnected = signal(false);
  staIp = signal('');
  contentRevision = signal(0);
  private artRevision = signal(0);

  constructor() {
    const savedIp = localStorage.getItem(DEVICE_IP_KEY);
    if (savedIp) {
      this.deviceIp.set(savedIp);
    }
    this.baseUrl = this.computeDeviceHttpRoot(savedIp || undefined);
  }

  requiresHostedLocalHelper(): boolean {
    return false;
  }

  hostedHelperUnavailableMessage(): string {
    return 'Hosted mode now uses the Vercel control plane for cloud access. Use WiFi only for a real local-direct DPA connection on the same network.';
  }

  private computeDeviceHttpRoot(ipOverride?: string): string {
    if (this.activeControlBase) return this.activeControlBase;
    const tunnel = readDeviceTunnelOverride();
    if (tunnel) return tunnel.replace(/\/$/, '');
    if (IS_DEV_PROXY) return DEV_API_BASE;
    const ip = ipOverride ?? this.deviceIp();
    return `http://${ip}`;
  }

  /** Control + upload roots to try, in priority order. */
  private candidateControlPlanes(ip: string): Array<{ control: string; upload: string; label: string }> {
    const planes: Array<{ control: string; upload: string; label: string }> = [];
    const tunnel = readDeviceTunnelOverride();
    const uploadTunnel = readDeviceUploadTunnelOverride();

    if (tunnel) {
      planes.push({
        control: tunnel.replace(/\/$/, ''),
        upload: (uploadTunnel || tunnel).replace(/\/$/, ''),
        label: 'tunnel',
      });
    }

    // Direct IP matches the on-device dashboard (no pops). The ng-serve proxy
    // forces Connection: close on every request and was the portal-only pop path.
    planes.push({
      control: `http://${ip}`,
      upload: `http://${ip}:81`,
      label: 'direct',
    });

    if (IS_DEV_PROXY) {
      planes.push({ control: DEV_API_BASE, upload: DEV_UPLOAD_BASE, label: 'dev-proxy' });
      planes.push({ control: HELPER_API_BASE, upload: HELPER_UPLOAD_BASE, label: 'local-helper' });
    }

    // De-dupe by control root
    const seen = new Set<string>();
    return planes.filter((plane) => {
      if (seen.has(plane.control)) return false;
      seen.add(plane.control);
      return true;
    });
  }

  private lockControlPlane(control: string, upload: string) {
    this.activeControlBase = control;
    this.activeUploadBase = upload;
    this.baseUrl = control;
  }

  private clearControlPlaneLock() {
    this.activeControlBase = null;
    this.activeUploadBase = null;
  }

  async hostedHelperReady(timeoutMs = 1200): Promise<boolean> {
    void timeoutMs;
    this.hostedHelperAvailability = { ok: false, checkedAt: Date.now() };
    return false;
  }

  private sanitizeDevicePath(path: string): string {
    let out = path.startsWith('/') ? path : `/${path}`;
    out = out.replace(/ /g, '_');
    out = out.replace(/[()']/g, '');
    out = out.replace(/[&#]/g, '_');
    return out;
  }

  /**
   * Keep HTTP playback/volume/cmd controls alive while the portal is on USB-C
   * Bridge. The bridge RPC alone cannot drive firmware `/api/*` commands.
   */
  async attachLocalHelperControlPlane(): Promise<boolean> {
    this.lockControlPlane(HELPER_API_BASE, HELPER_UPLOAD_BASE);
    const status = await this.fetchStatusJson(3500, { forceRefresh: true, maxAgeMs: 0 });
    if (!status) {
      this.clearControlPlaneLock();
      this.isConnected.set(false);
      this.lastStatus.set(null);
      return false;
    }
    this.syncStatusSignals(status);
    console.log(`[WiFi] Attached controls via local-helper (${HELPER_API_BASE}) for USB bridge`);
    return true;
  }

  async probe(ip?: string): Promise<boolean> {
    if (ip) {
      this.deviceIp.set(ip);
      localStorage.setItem(DEVICE_IP_KEY, ip);
    }
    const resolvedIp = ip ?? this.deviceIp();
    this.clearControlPlaneLock();

    for (const plane of this.candidateControlPlanes(resolvedIp)) {
      this.lockControlPlane(plane.control, plane.upload);
      const status = await this.fetchStatusJson(3500, { forceRefresh: true, maxAgeMs: 0 });
      if (status) {
        this.syncStatusSignals(status);
        console.log(`[WiFi] Connected via ${plane.label} (${plane.control})`);
        return true;
      }
    }

    this.clearControlPlaneLock();
    this.baseUrl = this.computeDeviceHttpRoot(resolvedIp);
    this.isConnected.set(false);
    if (!ip) {
      const recovered = await this.reprobeAfterTransientFailure();
      if (recovered) {
        this.isConnected.set(true);
        return true;
      }
    }

    this.isConnected.set(false);
    return false;
  }

  /** Try to find the device: saved IP first, then AP fallback */
  async autoConnect(): Promise<boolean> {
    const savedIp = localStorage.getItem(DEVICE_IP_KEY);

    // Try saved IP first (could be STA IP on home network)
    if (savedIp && savedIp !== DEFAULT_DEVICE_IP) {
      const ok = await this.probe(savedIp);
      if (ok) return true;
    }

    // Fall back to AP IP
    return this.probe(DEFAULT_DEVICE_IP);
  }

  /** Optimistic play window so UI/firmware guards engage before the next status poll. */
  private playbackQuietUntil = 0;

  /**
   * True only during the quiet window. The optimistic `player.playing` bit
   * used to stay true forever (polls are skipped while it is set), so the
   * fan portal never loaded songs after the first play.
   * A status object that is not the cached one can still count — that is a
   * fetch that has not armed the window yet.
   */
  isDevicePlaying(status: FirmwareStatus | null = this.lastStatus()): boolean {
    if (Date.now() < this.playbackQuietUntil) return true;
    if (status && status !== this.lastStatus() && status.player?.playing === true) return true;
    return false;
  }

  /** Mark playback active immediately so /api/art and library probes stay off the SD bus. */
  markPlaybackQuiet(ms = 120000) {
    this.playbackQuietUntil = Date.now() + ms;
    this.stopCloudAnalyticsRelay();
    const prev = this.lastStatus();
    if (!prev?.player) return;
    if (prev.player.playing === true) return;
    this.lastStatus.set({
      ...prev,
      player: { ...prev.player, playing: true },
    });
  }

  /** Clear optimistic play quiet (pause/stop). */
  clearPlaybackQuiet() {
    this.playbackQuietUntil = 0;
    const prev = this.lastStatus();
    if (prev?.player?.playing === true) {
      this.lastStatus.set({
        ...prev,
        player: { ...prev.player, playing: false },
      });
    }
    // Resume cloud relay only after playback stops.
    this.startCloudAnalyticsRelay();
  }

  async getStatus(options?: { timeoutMs?: number; maxAgeMs?: number; forceRefresh?: boolean }): Promise<FirmwareStatus> {
    const playing = this.isDevicePlaying();
    const status = await this.fetchStatusJson(options?.timeoutMs ?? 5000, {
      // While playing, reuse status a bit longer so soft-AP is not hammered — but never
      // block an explicit forceRefresh (connect / manual sync / SD recovery still need a live read).
      maxAgeMs: options?.maxAgeMs ?? (playing ? 12000 : STATUS_CACHE_WINDOW_MS),
      forceRefresh: options?.forceRefresh,
      preferUploadPlane: playing ? false : undefined,
    });
    if (!status) {
      this.isConnected.set(false);
      throw new Error('Device status unavailable');
    }
    return status;
  }

  /**
   * Pull artist + album directly from the device's live state.
   * Returns empty strings (not null) if the device hasn't been configured yet.
   */
  async pullMetadata(): Promise<{ ok: boolean; artist: string; album: string }> {
    const status = await this.fetchStatusJson(4000, { maxAgeMs: 2000 });
    if (!status) {
      return { ok: false, artist: '', album: '' };
    }
    return {
      ok: true,
      artist: typeof status.artist === 'string' ? status.artist : '',
      album: typeof status.album === 'string' ? status.album : '',
    };
  }

  /**
   * Verify that /art/cover.jpg actually landed on the device SD card.
   * Real firmware serves artwork via GET /api/art?path=/art/cover.jpg —
   * we do a lightweight range-0 GET (HEAD isn't routed) and check the
   * status code. 200 = file exists on SD.
   */
  async verifyCoverArt(path: string = '/art/cover.jpg'): Promise<boolean> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    // Never poke art/SD existence checks while audio is playing — that pops.
    if (this.isDevicePlaying()) {
      if (this.lastKnownGoodCoverPath === normalizedPath) return true;
      return (this.lastStatus()?.coverBytes ?? 0) > 0 || normalizedPath === '/art/cover.jpg';
    }
    if (
      (this.mainControlPlaneDown() || this.isBrowserHostileReadUrl(`${this.baseUrl}/api/art-exists`)) &&
      (normalizedPath === '/art/cover.jpg' || normalizedPath === '/art/cover.png')
    ) {
      return (this.lastStatus()?.coverBytes ?? 0) > 0 || !!this.lastKnownGoodCoverPath;
    }
    try {
      const existsUrl = `${this.baseUrl}/api/art-exists?path=${encodeURIComponent(normalizedPath)}`;
      const existsResponse = await fetch(existsUrl, {
        cache: 'no-store',
        signal: AbortSignal.timeout(2500),
      });
      if (existsResponse.ok) {
        const payload = await existsResponse.json().catch(() => null);
        if (payload && typeof payload.exists === 'boolean') {
          return payload.exists;
        }
      }

      // Older firmware fallback: a tiny range GET still answers existence,
      // but the dedicated exists endpoint is preferred to avoid streaming work.
      const artUrl = `${this.baseUrl}/api/art?path=${encodeURIComponent(normalizedPath)}&t=${Date.now()}`;
      const response = await fetch(artUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        signal: AbortSignal.timeout(4000),
      });
      return response.ok || response.status === 206;
    } catch {
      // Art probe failures must not mark the whole control plane down —
      // that forced :81 fallbacks and wiped cover URLs mid-playback.
      return false;
    }
  }

  /**
   * Where <img> should read artwork. Play/status stay on the direct device IP
   * (that path is pop-free). Artwork from localhost must stay same-origin
   * (/dpa-api) or the browser shows a broken image instead of the cover.
   */
  private artworkDisplayRoot(): string {
    if (IS_DEV_PROXY) return DEV_API_BASE;
    return this.baseUrl;
  }

  /** Public URL for device-hosted artwork (cache-busted). */
  coverArtUrl(path: string = '/art/cover.jpg'): string {
    // While playing, never mint a live /api/art URL — that opens SD and pops.
    if (this.isDevicePlaying()) {
      return this.lastCoverDataUrl || '';
    }
    return `${this.artworkDisplayRoot()}/api/art?path=${encodeURIComponent(path)}&rev=${encodeURIComponent(this.assetCacheKey(path))}`;
  }

  /** Stable cover URL for UI — prefers cached data URL while playing (no SD). */
  preferredCoverArtUrl(): string {
    if (this.isDevicePlaying()) {
      return this.lastCoverDataUrl || '';
    }
    const path = this.lastKnownGoodCoverPath
      || this.coverPathCache?.path
      || '/art/cover.jpg';
    return this.coverArtUrl(path);
  }

  /** Warm an in-memory cover so playback never needs another /api/art fetch. */
  async cacheCoverDataUrl(path?: string): Promise<string | null> {
    if (this.isDevicePlaying()) return this.lastCoverDataUrl;
    if (this.lastCoverDataUrl) return this.lastCoverDataUrl;
    if (this.coverFetch) return this.coverFetch;
    this.coverFetch = this.loadCoverDataUrl(path).finally(() => {
      this.coverFetch = null;
    });
    return this.coverFetch;
  }

  /**
   * One idle read of the cover file. Status already works on the direct device
   * IP, so try that first. A same-origin proxy is only the second try.
   * Do not call this while audio is playing.
   */
  private async loadCoverDataUrl(path?: string): Promise<string | null> {
    const paths = path ? [path] : ['/art/cover.jpg', '/art/cover.png'];
    const roots = this.coverFetchRoots();
    for (const coverPath of paths) {
      for (const root of roots) {
        if (this.isDevicePlaying()) return this.lastCoverDataUrl;
        const dataUrl = await this.fetchCoverBytes(root, coverPath);
        if (!dataUrl) continue;
        this.lastCoverDataUrl = dataUrl;
        this.lastKnownGoodCoverPath = coverPath;
        this.coverDataUrl.set(dataUrl);
        return dataUrl;
      }
    }
    return this.lastCoverDataUrl;
  }

  private coverFetchRoots(): string[] {
    const roots: string[] = [];
    const direct = (this.baseUrl || '').replace(/\/$/, '');
    const display = this.artworkDisplayRoot().replace(/\/$/, '');
    if (direct) roots.push(direct);
    if (display && display !== direct) roots.push(display);
    return roots;
  }

  private async fetchCoverBytes(root: string, coverPath: string): Promise<string | null> {
    const liveUrl = `${root}/api/art?path=${encodeURIComponent(coverPath)}&rev=${encodeURIComponent(this.assetCacheKey(coverPath))}`;
    try {
      const response = await fetch(liveUrl, {
        cache: 'no-store',
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      const mime = imageMime(bytes);
      if (!mime) return null;
      const blob = new Blob([bytes], { type: mime });
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }

  coverArtCandidateUrls(paths: string[] = ['/art/cover.jpg', '/art/cover.png']): string[] {
    // Never hand the UI live /api/art URLs while playing — img error fallbacks
    // were re-hitting SD and causing pops/clicks.
    if (this.isDevicePlaying()) {
      return this.lastCoverDataUrl ? [this.lastCoverDataUrl] : [];
    }
    return paths.map((path) => this.coverArtUrl(path));
  }

  async resolveAvailableCoverArtPath(paths: string[] = ['/art/cover.jpg', '/art/cover.png']): Promise<string | null> {
    const cacheKey = this.coverPathCacheKey();
    const status = this.lastStatus();

    // While playing: never re-probe SD for art. Keep what we already know.
    if (this.isDevicePlaying(status)) {
      return this.lastKnownGoodCoverPath || this.coverPathCache?.path || '/art/cover.jpg';
    }

    const ttlMs = 10000;
    if (this.coverPathCache && this.coverPathCache.key === cacheKey && (Date.now() - this.coverPathCache.checkedAt) < ttlMs) {
      return this.coverPathCache.path ?? this.lastKnownGoodCoverPath;
    }

    // coverBytes==0 is not proof of no art (status can omit it). Still probe once when idle.
    for (const path of paths) {
      if (await this.verifyCoverArt(path)) {
        this.lastKnownGoodCoverPath = path;
        this.coverPathCache = { key: cacheKey, path, checkedAt: Date.now() };
        return path;
      }
    }
    // Keep prior good path if a probe failed; only clear when we never had one.
    const fallback = this.lastKnownGoodCoverPath;
    this.coverPathCache = { key: cacheKey, path: fallback, checkedAt: Date.now() };
    return fallback;
  }

  /** Per-track artwork URL from device SD: /art/{stem}.jpg */
  trackArtUrl(trackFilename: string): string {
    // Never point <img> at live /api/art while audio is playing — SD pops.
    if (this.isDevicePlaying()) {
      return this.lastCoverDataUrl || '';
    }
    const base = trackFilename.split('/').pop() || trackFilename;
    const stem = base.replace(/\.(wav|dpa|WAV|DPA)$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'track';
    const path = `/art/${stem}.jpg`;
    return `${this.artworkDisplayRoot()}/api/art?path=${encodeURIComponent(path)}&rev=${this.assetCacheKey(path)}`;
  }

  trackArtCandidateUrls(trackFilename: string): string[] {
    if (this.isDevicePlaying()) {
      return this.lastCoverDataUrl ? [this.lastCoverDataUrl] : [];
    }
    const base = trackFilename.split('/').pop() || trackFilename;
    const stem = base.replace(/\.(wav|dpa|WAV|DPA)$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'track';
    return ['jpg', 'png', 'webp'].map((ext) =>
      `${this.artworkDisplayRoot()}/api/art?path=${encodeURIComponent(`/art/${stem}.${ext}`)}&rev=${this.assetCacheKey(`/art/${stem}.${ext}`)}`
    );
  }

  /** True when a URL would hit the device art endpoint (SD). */
  isLiveDeviceArtUrl(url: string | null | undefined): boolean {
    if (!url) return false;
    if (url.startsWith('data:')) return false;
    return /\/api\/art(\?|$)/.test(url) || /\/device-api\/api\/art(\?|$)/.test(url) || /\/dpa-api\/api\/art(\?|$)/.test(url);
  }

  /** Safe cover for UI while playing — never a live device art URL. */
  playbackSafeCoverUrl(preferred?: string | null): string {
    if (preferred && !this.isLiveDeviceArtUrl(preferred)) return preferred;
    if (this.lastCoverDataUrl) return this.lastCoverDataUrl;
    if (!this.isDevicePlaying() && preferred) return preferred;
    return '';
  }

  async getFanData(): Promise<any> {
    const response = await fetch(`${this.baseUrl}/api/fan.json`);
    return response.json();
  }

  async getCreatorData(): Promise<any> {
    const response = await fetch(`${this.baseUrl}/api/creator.json`);
    return response.json();
  }

  async getBookletData(): Promise<DeviceBookletPayload | null> {
    if (this.isDevicePlaying() || !this.canBrowserReadDevicePath('/api/booklet')) return null;
    return this.fetchJsonFile('/api/booklet', normalizeDeviceBookletPayload);
  }

  async pushBookletData(payload: DeviceBookletPayload): Promise<boolean> {
    return this.persistJsonFile('/data/booklet.json', 'booklet.json', payload);
  }

  async getAlbumMeta(): Promise<DeviceAlbumMetaPayload | null> {
    if (this.isDevicePlaying() || !this.canBrowserReadDevicePath('/api/album/meta')) return null;
    return this.fetchJsonFile('/api/album/meta', normalizeDeviceAlbumMetaPayload);
  }

  async pushAlbumMeta(payload: DeviceAlbumMetaPayload): Promise<boolean> {
    return this.persistJsonFile('/data/album_meta.json', 'album-meta.json', payload);
  }

  async sendCommand(opCode: number): Promise<boolean> {
    // Firmware parses "op" as hexadecimal string (base 16).
    const opHex = opCode.toString(16).padStart(2, '0');
    // 01=play, 03=next, 04=prev → SD must go quiet; 02=pause clears quiet.
    // Never open SD here (no cover cache) — that races I2S and creates pops.
    if (opCode === 0x01 || opCode === 0x03 || opCode === 0x04) {
      this.markPlaybackQuiet();
    }
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}/api/cmd?op=${opHex}`);
        const result = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result.ok === true) {
          if (opCode === 0x02) this.clearPlaybackQuiet();
          else if (opCode === 0x01 || opCode === 0x03 || opCode === 0x04) this.markPlaybackQuiet();
          return true;
        }
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return false;
  }

  async selectTrack(index: number): Promise<boolean> {
    // Lock quiet immediately — do NOT touch SD/cover here (play-edge pops).
    this.markPlaybackQuiet();
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}/api/track?i=${index}`);
        const result = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result.ok === true) {
          this.markPlaybackQuiet();
          return true;
        }
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    this.clearPlaybackQuiet();
    return false;
  }

  async playFile(path: string): Promise<boolean> {
    // Bible #2 pain: SPI bus contention — isolate networking/SD from I2S.
    // Cover must already be cached while idle. Never SD.open on the play edge.
    this.markPlaybackQuiet();
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}/api/audio/play?file=${encodeURIComponent(path)}`);
        const result = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result.ok === true) {
          this.markPlaybackQuiet();
          return true;
        }
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    this.clearPlaybackQuiet();
    return false;
  }

  async stopPlayback(): Promise<boolean> {
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}/api/audio/stop`);
        const result = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result.ok === true) {
          this.clearPlaybackQuiet();
          return true;
        }
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return false;
  }

  async seekTo(ms: number): Promise<boolean> {
    const clamped = Math.max(0, Math.floor(ms));
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}/api/audio/seek?ms=${clamped}`);
        const result = await response.json().catch(() => null);
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result?.ok === true || response.ok) return true;
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return false;
  }

  async getMeshPeers(): Promise<any> {
    // Mesh endpoint not implemented in current firmware build.
    return { active: false, peers: 0, peerList: [] };
  }

  // --- Playlist order ---

  async getPlaylistOrder(): Promise<string[]> {
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const url = `${root}/api/playlist/order`;
        const response = await fetch(url, { cache: 'no-store' });
        if (!response.ok) continue;
        const data = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        return Array.isArray(data?.order) ? data.order : [];
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return [];
  }

  async setPlaylistOrder(filenames: string[]): Promise<boolean> {
    await this.ensureAdminUnlocked();
    const payload = JSON.stringify({ order: filenames });
    for (const root of this.commandRootsInPriorityOrder()) {
      const url = `${root}/api/playlist/order`;
      const crossOrigin = this.isCrossOriginRequest(url);
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: payload,
          ...(crossOrigin ? { mode: 'no-cors' as RequestMode, cache: 'no-store' as RequestCache } : {}),
        };
        const response = await fetch(url, init);
        if (crossOrigin) {
          return true;
        }
        if (!response.ok) { if (root === this.baseUrl) this.noteMainControlPlaneUnavailable(); continue; }
        const result = await response.json().catch(() => null);
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        return !!result?.ok;
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return false;
  }

  // --- POST endpoints (new firmware additions) ---

  private lastPushedThemeJson = '';

  async pushTheme(theme: Theme, brightness?: number, gradEnd?: string): Promise<boolean> {
    try {
      // Flatten nested Theme into the flat key format the firmware expects
      const payload: Record<string, any> = {};
      if (brightness !== undefined) payload.brightness = brightness;
      if (gradEnd) payload.grad_end = gradEnd;
      if (theme.led) {
        if (theme.led.idle)     { payload.idle_color = theme.led.idle.color;     payload.idle_pattern = theme.led.idle.pattern; }
        if (theme.led.playback) { payload.play_color = theme.led.playback.color; payload.play_pattern = theme.led.playback.pattern; }
        if (theme.led.charging) { payload.charge_color = theme.led.charging.color; payload.charge_pattern = theme.led.charging.pattern; }
      }
      if (theme.dcnp) {
        payload.dcnp_concert = theme.dcnp.concert;
        payload.dcnp_video   = theme.dcnp.video;
        payload.dcnp_merch   = theme.dcnp.merch;
        payload.dcnp_signing = theme.dcnp.signing;
        payload.dcnp_remix   = theme.dcnp.remix;
        payload.dcnp_other   = theme.dcnp.other;
      }
      if ((theme as any).artist) payload.artist = (theme as any).artist;
      if ((theme as any).album)  payload.album  = (theme as any).album;

      const json = JSON.stringify(payload);
      if (json === this.lastPushedThemeJson) {
        return true;
      }

      const status = this.lastStatus();
      if (status?.player?.playing) {
        console.warn('[Wifi] pushTheme deferred — audio is playing');
        return true;
      }

      const ok = await this.postWithTimeout(`${this.baseUrl}/api/theme`, payload, 8000);
      if (ok) {
        this.lastPushedThemeJson = json;
        this.invalidateAfterMutation('/api/theme', { content: false, artwork: false });
      }
      return ok;
    } catch {
      return false;
    }
  }

  /**
   * Dedicated metadata push — updates artist/album on device (drives SSID + NVS).
   * Returns { ok, reason } so the UI can show the real failure cause.
   */
  async pushMetadata(artist: string, album: string, timeoutMs = 8000):
    Promise<{ ok: boolean; reason?: 'timeout' | 'network' | 'http' | 'firmware' | 'empty' }> {
    if (!artist && !album) return { ok: false, reason: 'empty' };
    const payload = JSON.stringify({ artist, album });

    for (const root of this.commandRootsInPriorityOrder()) {
      const url = `${root}/api/theme`;
      const crossOrigin = this.isCrossOriginRequest(url);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: payload,
          signal: ctrl.signal,
          ...(crossOrigin ? { mode: 'no-cors' as RequestMode, cache: 'no-store' as RequestCache } : {}),
        };
        const response = await fetch(url, init);
        clearTimeout(timer);

        if (crossOrigin) {
          await this.sleep(800);
          const status = await this.fetchStatusJson(3000, { forceRefresh: true, maxAgeMs: 0 });
          const deviceArtist = (status as any)?.artist ?? '';
          const deviceAlbum = (status as any)?.album ?? '';
          if ((artist && deviceArtist === artist) || (album && deviceAlbum === album)) {
            this.invalidateAfterMutation('/api/theme', { content: false, artwork: false });
            return { ok: true };
          }
          continue;
        }

        if (!response.ok) { if (root === this.baseUrl) this.noteMainControlPlaneUnavailable(); continue; }
        const result = await response.json().catch(() => null);
        if (result?.ok === true) {
          if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
          this.invalidateAfterMutation('/api/theme', { content: false, artwork: false });
          return { ok: true };
        }
        continue;
      } catch (e: any) {
        clearTimeout(timer);
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
        continue;
      }
    }
    return { ok: false, reason: 'network' };
  }

  private async postWithTimeout(url: string, payload: any, timeoutMs: number): Promise<boolean> {
    const jsonBody = JSON.stringify(payload);
    const crossOrigin = this.isCrossOriginRequest(url);
    if (crossOrigin) {
      for (const root of this.commandRootsInPriorityOrder()) {
        const targetUrl = `${root}/api/theme`;
        try {
          await fetch(targetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: jsonBody,
            mode: 'no-cors',
            cache: 'no-store',
          });
          await this.sleep(600);
          return true;
        } catch {
          if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
        }
      }
      return false;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: jsonBody,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!response.ok) return false;
      const result = await response.json().catch(() => null);
      return !!result && result.ok === true;
    } catch {
      clearTimeout(timer);
      return false;
    }
  }

  async previewLed(mode: LedPreviewMode, params: LedPreviewParams): Promise<boolean> {
    try {
      const query = new URLSearchParams();
      query.set('mode', mode);
      if (params.color) query.set('color', params.color);
      if (params.pattern) query.set('pattern', params.pattern);
      if (params.gradEnd) query.set('gradEnd', params.gradEnd);
      if (typeof params.brightness === 'number') {
        query.set('brightness', String(Math.max(0, Math.min(100, Math.round(params.brightness)))));
      }
      const response = await fetch(`${this.baseUrl}/api/led/preview?${query.toString()}`);
      const result = await response.json();
      return result.ok === true;
    } catch {
      return false;
    }
  }

  async pushCapsule(eventType: DcnpEventType, capsuleId: string, payload: any): Promise<boolean> {
    try {
      const flat: Record<string, any> = {
        eventType,
        capsuleId,
        title: payload?.title || 'Capsule',
        description: payload?.description || '',
        date: payload?.metadata?.date || new Date().toISOString(),
        delivered: true,
      };
      if (typeof payload?.price === 'number') flat.price = payload.price;
      if (payload?.cta?.label) flat.ctaLabel = payload.cta.label;
      if (payload?.cta?.url)   flat.ctaUrl   = payload.cta.url;
      if (payload?.imageUrl)   flat.hasImage  = true;

      const response = await fetch(`${this.baseUrl}/api/capsule`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(flat),
      });
      const result = await response.json();
      if (result.ok === true) {
        this.invalidateAfterMutation(`/capsules/${capsuleId}`, { content: true, artwork: false });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async pushManifest(manifest: any): Promise<boolean> {
    // Manifest ingest endpoint is not implemented in current firmware.
    // Keep method for API compatibility while returning false explicitly.
    return false;
  }

  // --- Storage & Tracks ---

  async getStorageInfo(): Promise<StorageStatus | null> {
    if (this.isDevicePlaying()) return this.lastStatus()?.storage ?? null;
    try {
      const response = await fetch(`${this.baseUrl}/api/storage`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      });
      return (await response.json()) as StorageStatus;
    } catch { return null; }
  }

  /** Last successful on-device track list. Shown while playback keeps SD quiet. */
  private lastDeviceTracks: DeviceTrack[] = [];

  async getDeviceTracks(): Promise<DeviceTrack[]> {
    // /api/audio/tracks walks the SD directory — never during playback.
    // Return the songs we already have so the fan portal does not go blank.
    if (this.isDevicePlaying()) return this.lastDeviceTracks;
    const uploadRoot = this.uploadBaseUrl();
    const roots = Array.from(new Set(
      this.mainControlPlaneDown()
        ? [uploadRoot, this.baseUrl]
        : [this.baseUrl, uploadRoot]
    ));
    for (const root of roots) {
      const fromTracks = await this.readTrackList(root, '/api/audio/tracks', 'tracks');
      if (fromTracks.length > 0) {
        this.lastDeviceTracks = fromTracks;
        return fromTracks;
      }
      const fromWavs = await this.readTrackList(root, '/api/audio/wavs', 'wavs');
      if (fromWavs.length > 0) {
        this.lastDeviceTracks = fromWavs;
        return fromWavs;
      }
    }
    return this.lastDeviceTracks;
  }

  private async readTrackList(root: string, path: '/api/audio/tracks' | '/api/audio/wavs', key: 'tracks' | 'wavs'): Promise<DeviceTrack[]> {
    try {
      const url = `${root}${path}`;
      const init: RequestInit = { cache: 'no-store' };
      if (!this.isCrossOriginRequest(url)) {
        init.headers = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
      }
      const response = await fetch(url, init);
      if (!response.ok) return [];
      if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
      const data = await response.json();
      const rows = Array.isArray(data?.[key]) ? data[key] : [];
      // A shorter list than storage.trackCount is still the song list.
      // Rejecting it (one file failed to open, or the count was ahead)
      // made the fan portal show zero tracks.
      return rows.map((row: any, i: number) => this.mapTrackResponse(
        key === 'wavs' ? { ...row, format: row?.format || 'wav', codec: row?.codec || 'wav' } : row,
        i,
      ));
    } catch {
      if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      return [];
    }
  }

  private mapTrackResponse(track: any, i: number): DeviceTrack {
    const path: string = track.path || track.file || track.filename || '';
    const lowerPath = path.toLowerCase();
    const inferredFormat: 'dpa' | 'wav' =
      track.format === 'dpa' || lowerPath.endsWith('.dpa') ? 'dpa' : 'wav';
    const title =
      track.title ||
      path
        .split('/')
        .pop()
        ?.replace(/\.(wav|dpa)$/i, '')
        .replace(/_/g, ' ') ||
      `Track ${i + 1}`;
    const sizeBytes = Number(track.size || 0);
    return {
      index: Number(track.idx ?? track.index ?? i),
      filename: path,
      title,
      sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
      plays: Number(track.plays || 0),
      durationMs: Number(track.durationMs || 0),
      format: inferredFormat,
      codec: track.codec || (inferredFormat === 'dpa' ? 'dpa' : 'wav'),
      sampleRate: track.sampleRate ? Number(track.sampleRate) : undefined,
      channels: track.channels ? Number(track.channels) : undefined,
      bitsPerSample: track.bitsPerSample ? Number(track.bitsPerSample) : undefined,
    } as DeviceTrack;
  }

  async getCapsules(): Promise<DeviceCapsuleRecord[]> {
    if (this.isDevicePlaying() || !this.canBrowserReadDevicePath('/api/capsules')) return [];
    try {
      const url = `${this.baseUrl}/api/capsules`;
      const response = await fetch(url, this.jsonReadRequestInit(url, 4000));
      const data = await response.json();
      return (data.capsules ?? []).map((capsule: any) => normalizeDeviceCapsuleRecord(capsule));
    } catch {
      return [];
    }
  }

  async getAnalytics(): Promise<
    {
      idx: number;
      path?: string;
      plays: number;
      skips: number;
      listenMs: number;
      lastPlayedAt?: number;
      rating: number;
    }[]
  > {
    if (this.mainControlPlaneDown() || this.isDevicePlaying()) return [];
    try {
      const url = `${this.baseUrl}/api/analytics`;
      const response = await fetch(url, this.jsonReadRequestInit(url, 4000));
      if (response.ok) {
        this.mainControlPlaneUnavailableUntil = 0;
      }
      const data = await response.json();
      return data.tracks ?? [];
    } catch {
      this.noteMainControlPlaneUnavailable();
      return [];
    }
  }

  async getFavorites(): Promise<string[]> {
    try {
      const response = await fetch(`${this.baseUrl}/api/favorites`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
      });
      const data = await response.json();
      return data.favorites ?? [];
    } catch {
      return [];
    }
  }

  async setFavorite(path: string, state: boolean): Promise<boolean> {
    try {
      const response = await fetch(
        `${this.baseUrl}/api/favorites/set?file=${encodeURIComponent(path)}&state=${state ? 'true' : 'false'}`
      );
      const data = await response.json();
      if (data.ok === true) {
        this.clearTransientCaches({ content: false, artwork: false });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  // --- Delete File from SD ---

  async deleteFile(path: string): Promise<boolean> {
    await this.ensureAdminUnlocked();
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const url = `${root}/api/sd/delete?path=${encodeURIComponent(path)}`;
        const response = await fetch(url);
        const result = await response.json();
        if (root === this.baseUrl) this.mainControlPlaneUnavailableUntil = 0;
        if (result.ok === true) {
          this.invalidateAfterMutation(path, { content: true, artwork: path.startsWith('/art/') });
          return true;
        }
      } catch {
        if (root === this.baseUrl) this.noteMainControlPlaneUnavailable();
      }
    }
    return false;
  }

  // --- .dpa File Upload ---

  async uploadDpaFile(file: File, onProgress?: (percent: number) => void): Promise<boolean> {
    const name = file.name.toLowerCase().endsWith('.dpa')
      ? file.name
      : `${file.name.replace(/\.[^/.]+$/, '') || 'track'}.dpa`;
    return this.uploadFileToPath(file, `/tracks/${name}`, onProgress);
  }

  async uploadFileToPath(file: Blob | File, path: string, onProgress?: (percent: number) => void): Promise<boolean> {
    return this.enqueueUpload(async () => {
      await this.ensureAdminUnlocked();
      const writable = await this.waitForWritableWindow();
      if (!writable) {
        return false;
      }
      let devicePath = this.sanitizeDevicePath(path);
      let uploadBlob: Blob | File = file;

      // Phase 5: every /tracks/ audio upload must land as DUID-bound AES-GCM DPA1.
      if (devicePath.startsWith('/tracks/')) {
        const prepared = await this.ensureEncryptedTrackUpload(file, devicePath);
        if (!prepared) {
          console.error('[Upload] Phase 5 encrypt failed — refusing plaintext track upload');
          return false;
        }
        uploadBlob = prepared.blob;
        devicePath = prepared.path;
      }

      const fallbackName = (file instanceof File) ? file.name : devicePath.split('/').pop() || 'upload.bin';
      const deviceFilename = devicePath.split('/').pop() || fallbackName;
      const maxAttempts = uploadBlob.size > 8 * 1024 * 1024 ? 3 : 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const transferred = await this.runUploadAttempt(uploadBlob, devicePath, onProgress);
        if (transferred) {
          await this.waitForUploadStateToSettle();
          const verified = await this.verifyUploadPath(devicePath, deviceFilename);
          if (verified) {
            this.invalidateAfterMutation(devicePath, {
              bytes: uploadBlob.size,
              content: true,
              artwork: devicePath.startsWith('/art/'),
            });
            onProgress?.(100);
            return true;
          }
          console.warn(`[Upload] Verification failed for ${devicePath} on attempt ${attempt}`);
        } else {
          console.warn(`[Upload] Transfer failed for ${devicePath} on attempt ${attempt}`);
        }

        if (attempt < maxAttempts) {
          await this.reprobeAfterTransientFailure();
          await this.sleep(350 * attempt);
        }
      }

      return false;
    }).catch((err) => {
      console.error('[Upload] Transfer error:', err);
      return false;
    });
  }

  /**
   * Phase 5 gate: ensure track payloads are DPA1 with DUID-bound AES-GCM.
   * Already-encrypted DPA1 files pass through unchanged.
   */
  private async ensureEncryptedTrackUpload(
    file: Blob | File,
    devicePath: string
  ): Promise<{ blob: Blob; path: string } | null> {
    const duid = (this.lastStatus()?.duid || '').trim();
    if (!duid || duid === 'DPA-SIM-1234') {
      console.error('[Upload] Missing real DUID — cannot encrypt track');
      return null;
    }

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const isDpa1 =
      bytes.length >= 6 &&
      bytes[0] === 0x44 && bytes[1] === 0x50 && bytes[2] === 0x41 && bytes[3] === 0x31;
    const encryptedFlag = isDpa1 && (bytes[5] & 0x08) !== 0;

    if (isDpa1 && encryptedFlag) {
      const path = devicePath.toLowerCase().endsWith('.dpa')
        ? devicePath
        : `${devicePath.replace(/\.[^/.]+$/, '')}.dpa`;
      return { blob: file, path };
    }

    let wavBuf: ArrayBuffer;
    let meta: { title: string; originalFilename: string } = {
      title: (file instanceof File ? file.name : devicePath.split('/').pop() || 'track').replace(/\.[^/.]+$/, ''),
      originalFilename: file instanceof File ? file.name : devicePath.split('/').pop() || 'track.wav',
    };

    if (isDpa1 && !encryptedFlag) {
      try {
        const header = this.cryptoService.parseDpaAudioHeader(buf);
        wavBuf = this.cryptoService.extractDpaAudioPayload(buf);
        meta = {
          title: header.title || meta.title,
          originalFilename: header.originalFilename || meta.originalFilename,
        };
      } catch (err) {
        console.error('[Upload] Invalid plaintext DPA1:', err);
        return null;
      }
    } else {
      // Treat as WAV (or reject non-RIFF)
      const ascii = String.fromCharCode(...bytes.slice(0, 4));
      if (ascii !== 'RIFF') {
        console.error('[Upload] Track upload must be WAV or DPA1');
        return null;
      }
      wavBuf = buf;
    }

    try {
      const encrypted = await this.cryptoService.packageWavAsDpaEncrypted(wavBuf, meta, duid);
      const path = devicePath.toLowerCase().endsWith('.dpa')
        ? devicePath
        : `${devicePath.replace(/\.[^/.]+$/, '')}.dpa`;
      return {
        blob: new Blob([encrypted], { type: 'application/octet-stream' }),
        path,
      };
    } catch (err) {
      console.error('[Upload] packageWavAsDpaEncrypted failed:', err);
      return null;
    }
  }

  // --- Volume & EQ ---

  private async fetchCommandOk(pathWithQuery: string): Promise<boolean> {
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const response = await fetch(`${root}${pathWithQuery}`);
        const result = await response.json();
        if (result?.ok === true) return true;
      } catch {
        /* try next plane */
      }
    }
    return false;
  }

  async setVolume(volume: number): Promise<boolean> {
    return this.fetchCommandOk(`/api/volume?level=${volume}`);
  }

  async setEqPreset(preset: EqPreset): Promise<boolean> {
    this.patchAudioPresentation({ eq: preset });
    const ok = await this.fetchCommandOk(`/api/eq?preset=${encodeURIComponent(preset)}`);
    // Do not force a status poll mid-play on failure — that pops; keep optimistic UI.
    return ok;
  }

  async setStereoWidth(mode: AudioWidthMode): Promise<boolean> {
    this.patchAudioPresentation({ width: mode });
    return this.fetchCommandOk(`/api/audio/stereo-width?mode=${encodeURIComponent(mode)}`);
  }

  async setPlaybackMode(mode: PlaybackMode): Promise<boolean> {
    try {
      // Firmware currently supports only normal/repeat_one.
      if (mode !== 'normal' && mode !== 'repeat_one') return false;
      this.patchAudioPresentation({ mode });
      return this.fetchCommandOk(`/api/mode?mode=${encodeURIComponent(mode)}`);
    } catch { return false; }
  }

  // --- Bluetooth A2DP Audio ---

  async scanA2dpDevices(): Promise<A2dpDevice[]> {
    // A2DP scan endpoint is not implemented in current firmware.
    return [];
  }

  async connectA2dp(addr: string): Promise<boolean> {
    // A2DP connect endpoint is not implemented in current firmware.
    return false;
  }

  async disconnectA2dp(): Promise<boolean> {
    // A2DP disconnect endpoint is not implemented in current firmware.
    return false;
  }

  async getA2dpDevices(): Promise<A2dpDevice[]> {
    // A2DP devices endpoint is not implemented in current firmware.
    return [];
  }

  // --- WiFi Station Management ---

  async getWifiStatus(): Promise<WifiStatus | null> {
    try {
      const response = await fetch(`${this.baseUrl}/api/wifi/status`, {
        signal: AbortSignal.timeout(4000),
      });
      return (await response.json()) as WifiStatus;
    } catch { return null; }
  }

  async scanWifiNetworks(): Promise<WifiNetwork[]> {
    try {
      await this.ensureAdminUnlocked();
      const response = await fetch(`${this.baseUrl}/api/wifi/scan`, {
        signal: AbortSignal.timeout(12000),
      });
      const data = await response.json();
      return (data.networks ?? []) as WifiNetwork[];
    } catch { return []; }
  }

  async connectToWifi(ssid: string, password: string): Promise<{ ok: boolean; ip: string }> {
    try {
      await this.ensureAdminUnlocked();
      const url = `${this.baseUrl}/api/wifi/connect?ssid=${encodeURIComponent(ssid)}&pass=${encodeURIComponent(password)}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(8000),
      });
      const data = await response.json();
      if (data.pending) {
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          await new Promise<void>((r) => setTimeout(r, 500));
          const st = await this.getWifiStatus();
          if (!st?.sta) continue;
          if (st.sta.joinPending) continue;
          if (st.sta.connected && st.sta.ip) {
            this.staConnected.set(true);
            this.staIp.set(st.sta.ip);
            localStorage.setItem(DEVICE_IP_KEY, st.sta.ip);
            return { ok: true, ip: st.sta.ip };
          }
          return { ok: false, ip: '' };
        }
        return { ok: false, ip: '' };
      }
      if (data.ok && data.ip) {
        this.staConnected.set(true);
        this.staIp.set(data.ip);
        localStorage.setItem(DEVICE_IP_KEY, data.ip);
      }
      return { ok: data.ok ?? false, ip: data.ip ?? '' };
    } catch {
      return { ok: false, ip: '' };
    }
  }

  async disconnectWifi(): Promise<boolean> {
    try {
      await this.ensureAdminUnlocked();
      const response = await fetch(`${this.baseUrl}/api/wifi/disconnect`);
      const data = await response.json();
      this.staConnected.set(false);
      this.staIp.set('');
      localStorage.removeItem(DEVICE_IP_KEY);
      return data.ok ?? false;
    } catch { return false; }
  }

  async configurePrivateIngest(baseUrl: string, deviceToken: string): Promise<boolean> {
    try {
      await this.ensureAdminUnlocked();
      const url = `${this.baseUrl}/api/ingest/config?base=${encodeURIComponent(baseUrl)}&token=${encodeURIComponent(deviceToken)}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(8000),
      });
      const payload = await response.json();
      return payload.ok === true;
    } catch {
      return false;
    }
  }

  async clearPrivateIngestConfiguration(): Promise<boolean> {
    try {
      await this.ensureAdminUnlocked();
      const response = await fetch(`${this.baseUrl}/api/ingest/clear`, {
        signal: AbortSignal.timeout(8000),
      });
      const payload = await response.json();
      return payload.ok === true;
    } catch {
      return false;
    }
  }

  async pushFileToPrivateIngest(
    path: string,
    albumId: string,
    kind = 'support'
  ): Promise<{ ok: boolean; state?: string; lastError?: string; lastSessionId?: string }> {
    try {
      await this.ensureAdminUnlocked();
      const url = `${this.baseUrl}/api/ingest/push?path=${encodeURIComponent(path)}&albumId=${encodeURIComponent(albumId)}&kind=${encodeURIComponent(kind)}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(120000),
      });
      const payload = await response.json();
      return {
        ok: payload.ok === true,
        state: payload.state,
        lastError: payload.lastError,
        lastSessionId: payload.lastSessionId,
      };
    } catch {
      return { ok: false, lastError: 'request_failed' };
    }
  }

  private cloudRelayTimer: ReturnType<typeof setInterval> | null = null;

  async relayAnalyticsToCloud(): Promise<void> {
    const apiBase = dpaInternalApiBaseUrl();
    if (!apiBase) return;
    // Analytics reads hit the device SD path — never during playback.
    if (this.isDevicePlaying()) return;
    try {
      const tracks = await this.getAnalytics();
      if (!tracks.length) return;
      const status = this.lastStatus();
      const deviceId = status?.duid || '';
      if (!deviceId) return;

      const events: any[] = [];
      for (const t of tracks) {
        const trackPath = t.path || '';
        const trackTitle = trackPath.split('/').pop()?.replace(/\.(wav|dpa)$/i, '').replace(/_/g, ' ') || '';
        if (t.plays > 0) events.push({ type: 'play', deviceId, trackPath, trackTitle, value: 1, metadata: { cumulative: t.plays } });
        if (t.skips > 0) events.push({ type: 'skip', deviceId, trackPath, trackTitle, value: 1, metadata: { cumulative: t.skips } });
        if (t.listenMs > 0) events.push({ type: 'listen_ms', deviceId, trackPath, trackTitle, value: t.listenMs });
      }
      if (!events.length) return;

      await fetch(`${apiBase}/analytics/events`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events }),
      });
    } catch {
      // best effort
    }
  }

  startCloudAnalyticsRelay(): void {
    this.stopCloudAnalyticsRelay();
    void this.relayAnalyticsToCloud();
    this.cloudRelayTimer = setInterval(() => void this.relayAnalyticsToCloud(), 60000);
  }

  stopCloudAnalyticsRelay(): void {
    if (this.cloudRelayTimer) {
      clearInterval(this.cloudRelayTimer);
      this.cloudRelayTimer = null;
    }
  }

  disconnect(): void {
    this.stopCloudAnalyticsRelay();
    this.clearControlPlaneLock();
    this.isConnected.set(false);
    this.lastStatus.set(null);
    this.staConnected.set(false);
    this.staIp.set('');
    this.isAdminUnlocked = false;
    this.lastStatusAt = 0;
    this.statusRequest = null;
    this.preferredStatusPlane = 'main';
    this.uploadStatusFallbackUntil = 0;
    this.lastCoverDataUrl = null;
    this.coverDataUrl.set('');
    this.coverFetch = null;
  }

  clearTransientCaches(options?: { content?: boolean; artwork?: boolean }) {
    this.lastStatusAt = 0;
    this.statusRequest = null;
    this.uploadStatusFallbackUntil = 0;
    if (options?.content) {
      this.contentRevision.update((value) => value + 1);
    }
    if (options?.artwork) {
      this.artRevision.update((value) => value + 1);
      this.coverPathCache = null;
      this.lastCoverDataUrl = null;
      this.coverDataUrl.set('');
    }
  }

  audioPresentation(status: FirmwareStatus | null = this.lastStatus()): DeviceAudioPresentation | null {
    if (!status) return null;
    return {
      ...status.audio,
      width: status.audio.width ?? 'off',
      hasLiveStatus: true,
    };
  }

  themePresentation(status: FirmwareStatus | null = this.lastStatus()): DeviceThemePresentation | null {
    if (!status) return null;
    const led = status.led;
    const dcnp = status.dcnp;
    return {
      led: {
        idle: {
          color: led?.idle?.color ?? '#ff4bcb',
          pattern: this.normalizeLedPattern(led?.idle?.pattern, 'breathing'),
          fullSpectrum: led?.idle?.fullSpectrum === true,
        },
        playback: {
          color: led?.playback?.color ?? '#00f1df',
          pattern: this.normalizeLedPattern(led?.playback?.pattern, 'vu_classic'),
          fullSpectrum: led?.playback?.fullSpectrum === true,
        },
        charging: {
          color: led?.charging?.color ?? '#ffcc33',
          pattern: this.normalizeLedPattern(led?.charging?.pattern, 'breathing'),
          fullSpectrum: led?.charging?.fullSpectrum === true,
        },
        brightness: this.clampPercent(led?.brightness ?? 80),
        gradEnd: this.normalizeColor(led?.gradEnd, '#ff6600'),
      },
      dcnp: {
        concert: this.normalizeColor(dcnp?.concert, '#ff3366'),
        video: this.normalizeColor(dcnp?.video, '#3366ff'),
        merch: this.normalizeColor(dcnp?.merch, '#33ff99'),
        signing: this.normalizeColor(dcnp?.signing, '#ffcc00'),
        remix: this.normalizeColor(dcnp?.remix, '#cc33ff'),
        other: this.normalizeColor(dcnp?.other, '#ffffff'),
      },
    };
  }

  private syncStatusSignals(status: FirmwareStatus) {
    const normalizedStatus = this.normalizeFirmwareStatus(status);
    // Hold SD-quiet for the rest of this song, then allow one status check.
    // A fixed latch that never expired hid the fan track list after play.
    if (normalizedStatus.player?.playing === true) {
      const duration = Number(normalizedStatus.player.durationMs || 0);
      const pos = Number(normalizedStatus.player.posMs || 0);
      const remain = duration > pos + 500 ? duration - pos + 6000 : 120000;
      this.playbackQuietUntil = Math.max(this.playbackQuietUntil, Date.now() + remain);
    } else if (Date.now() >= this.playbackQuietUntil) {
      this.playbackQuietUntil = 0;
    }
    const prev = this.lastStatus();
    // Avoid Fan Portal flash: do not publish a new status object when nothing
    // user-visible changed (every poll was rebuilding the whole reactive tree).
    if (prev && this.statusVisuallyEqual(prev, normalizedStatus)) {
      this.lastStatusAt = Date.now();
      this.isConnected.set(true);
      return;
    }
    this.lastStatus.set(normalizedStatus);
    this.isConnected.set(true);
    this.lastStatusAt = Date.now();

    if (normalizedStatus.sta?.connected && normalizedStatus.sta.ip) {
      this.staConnected.set(true);
      this.staIp.set(normalizedStatus.sta.ip);
      localStorage.setItem(DEVICE_IP_KEY, normalizedStatus.sta.ip);
    } else {
      this.staConnected.set(false);
      this.staIp.set('');
    }
  }

  private statusVisuallyEqual(a: FirmwareStatus, b: FirmwareStatus): boolean {
    return a.player?.playing === b.player?.playing
      && (a.player?.trackId || '') === (b.player?.trackId || '')
      && (a.player?.trackTitle || '') === (b.player?.trackTitle || '')
      && Math.floor((a.player?.posMs || 0) / 1000) === Math.floor((b.player?.posMs || 0) / 1000)
      && (a.audio?.volume ?? -1) === (b.audio?.volume ?? -1)
      && (a.audio?.eq || '') === (b.audio?.eq || '')
      && (a.audio?.width || '') === (b.audio?.width || '')
      && (a.audio?.mode || '') === (b.audio?.mode || '')
      && (a.coverBytes ?? 0) === (b.coverBytes ?? 0)
      && (a.duid || '') === (b.duid || '')
      && (a.album || '') === (b.album || '')
      && (a.artist || '') === (b.artist || '')
      && (a.bootState || '') === (b.bootState || '')
      && (a.uploadState || '') === (b.uploadState || '')
      && (a.storage?.trackCount ?? -1) === (b.storage?.trackCount ?? -1);
  }

  /** Patch live audio fields so EQ / width / mode UI updates without a full poll race. */
  patchAudioPresentation(patch: Partial<{ volume: number; eq: EqPreset; width: AudioWidthMode; mode: PlaybackMode }>) {
    const prev = this.lastStatus();
    if (!prev) return;
    const base = prev.audio ?? {
      volume: 75,
      eq: 'flat' as EqPreset,
      width: 'off' as AudioWidthMode,
      mode: 'normal' as PlaybackMode,
      a2dp: 'disconnected' as const,
      a2dpDevice: '',
    };
    const nextAudio = {
      ...base,
      ...(patch.volume !== undefined ? { volume: this.clampPercent(patch.volume) } : {}),
      ...(patch.eq !== undefined ? { eq: this.normalizeEqPreset(patch.eq) } : {}),
      ...(patch.width !== undefined ? { width: this.normalizeAudioWidthMode(patch.width) } : {}),
      ...(patch.mode !== undefined ? { mode: this.normalizePlaybackMode(patch.mode) } : {}),
    };
    this.lastStatus.set({ ...prev, audio: nextAudio });
  }

  private normalizeFirmwareStatus(status: FirmwareStatus): FirmwareStatus {
    const normalizedAudio = {
      volume: this.clampPercent(status.audio?.volume ?? 75),
      eq: this.normalizeEqPreset(status.audio?.eq),
      width: this.normalizeAudioWidthMode(status.audio?.width),
      mode: this.normalizePlaybackMode(status.audio?.mode),
      a2dp: this.normalizeA2dpState(status.audio?.a2dp),
      a2dpDevice: typeof status.audio?.a2dpDevice === 'string' ? status.audio.a2dpDevice : '',
    };

    const theme = this.themePresentation(status);

    return {
      ...status,
      battery: {
        present: status.battery?.present,
        voltage: Number(status.battery?.voltage ?? 0),
        percent: this.clampPercent(status.battery?.percent ?? 0),
        charging: status.battery?.charging === true,
      },
      audio: normalizedAudio,
      led: theme?.led,
      dcnp: theme?.dcnp,
      favorites: {
        count: Math.max(0, Number(status.favorites?.count ?? 0)),
        items: Array.isArray(status.favorites?.items)
          ? status.favorites!.items.filter((item): item is string => typeof item === 'string')
          : [],
        current: status.favorites?.current === true,
      },
    };
  }

  private clampPercent(value: number): number {
    return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  }

  private normalizeEqPreset(value: unknown): EqPreset {
    return KNOWN_EQ_PRESETS.includes(value as EqPreset) ? (value as EqPreset) : 'flat';
  }

  private normalizeAudioWidthMode(value: unknown): AudioWidthMode {
    return KNOWN_AUDIO_WIDTH_MODES.includes(value as AudioWidthMode) ? (value as AudioWidthMode) : 'off';
  }

  private normalizePlaybackMode(value: unknown): PlaybackMode {
    return KNOWN_PLAYBACK_MODES.includes(value as PlaybackMode) ? (value as PlaybackMode) : 'normal';
  }

  private normalizeA2dpState(value: unknown): A2dpState {
    return KNOWN_A2DP_STATES.includes(value as A2dpState) ? (value as A2dpState) : 'disconnected';
  }

  private normalizeLedPattern(value: unknown, fallback: LedPattern): LedPattern {
    return KNOWN_LED_PATTERNS.has(value as LedPattern) ? (value as LedPattern) : fallback;
  }

  private normalizeColor(value: unknown, fallback: string): string {
    return typeof value === 'string' && /^#([0-9a-f]{6})$/i.test(value.trim()) ? value.trim() : fallback;
  }

  private assetCacheKey(path: string): string {
    const revision = this.artRevision();
    const status = this.lastStatus();
    const coverBytes = status?.coverBytes ?? 0;
    const lastUploadPath = status?.lastUploadPath ?? '';
    const lastUploadBytes = status?.lastUploadBytes ?? 0;
    const uploadToken = lastUploadPath === path ? lastUploadBytes : 0;
    return `${revision}-${coverBytes}-${uploadToken}`;
  }

  private coverPathCacheKey(): string {
    const revision = this.artRevision();
    const status = this.lastStatus();
    const coverBytes = status?.coverBytes ?? 0;
    const lastUploadPath = status?.lastUploadPath ?? '';
    const lastUploadBytes = status?.lastUploadBytes ?? 0;
    const uploadToken = (lastUploadPath === '/art/cover.jpg' || lastUploadPath === '/art/cover.png') ? lastUploadBytes : 0;
    return `${revision}-${coverBytes}-${uploadToken}`;
  }

  private noteOptimisticMutation(path: string, bytes?: number) {
    const current = this.lastStatus();
    if (!current) return;
    this.lastStatus.set({
      ...current,
      lastUploadPath: path,
      lastUploadBytes: typeof bytes === 'number' ? bytes : current.lastUploadBytes,
    });
  }

  private invalidateAfterMutation(
    path: string,
    options?: { bytes?: number; content?: boolean; artwork?: boolean; refreshStatus?: boolean }
  ) {
    this.noteOptimisticMutation(path, options?.bytes);
    this.clearTransientCaches({
      content: options?.content ?? true,
      artwork: options?.artwork ?? path.startsWith('/art/'),
    });
    if (options?.refreshStatus === false) return;
    void this.fetchStatusJson(4000, { forceRefresh: true, maxAgeMs: 0 }).catch(() => null);
  }

  private uploadBaseUrl(): string {
    if (this.activeUploadBase) return this.activeUploadBase;
    if (IS_DEV_PROXY && this.baseUrl === DEV_API_BASE) return DEV_UPLOAD_BASE;
    if (this.baseUrl === HELPER_API_BASE) return HELPER_UPLOAD_BASE;
    const uploadTunnel = readDeviceUploadTunnelOverride();
    // Hosted HTTPS can use a direct HTTPS upload tunnel to bypass
    // Vercel request-body limits for large device transfers.
    if (uploadTunnel) return uploadTunnel.replace(/\/$/, '');
    const mainTunnel = readDeviceTunnelOverride();
    if (mainTunnel) {
      try {
        const u = new URL(mainTunnel);
        u.port = '81';
        return u.origin;
      } catch {
        /* fall through */
      }
    }
    if (this.baseUrl.startsWith('/')) return DEV_UPLOAD_BASE;
    const host = this.baseUrl.replace(/^https?:\/\//, '').replace(/[:/].*$/, '');
    return `http://${host}:81`;
  }

  private isCrossOriginRequest(url: string): boolean {
    if (typeof window === 'undefined') return false;
    try {
      return new URL(url, window.location.href).origin !== window.location.origin;
    } catch {
      return false;
    }
  }

  private async fetchStatusJson(
    timeoutMs: number,
    options?: { forceRefresh?: boolean; maxAgeMs?: number; preferUploadPlane?: boolean }
  ): Promise<FirmwareStatus | null> {
    const maxAgeMs = options?.maxAgeMs ?? 0;
    const cached = this.lastStatus();
    const cacheAgeMs = cached ? (Date.now() - this.lastStatusAt) : Number.POSITIVE_INFINITY;
    if (!options?.forceRefresh && cached && (Date.now() - this.lastStatusAt) <= maxAgeMs) {
      return cached;
    }
    if (!options?.forceRefresh && cached && Date.now() < this.statusRateLimitedUntil && cacheAgeMs <= STATUS_STALE_FALLBACK_MS) {
      return cached;
    }
    if (!options?.forceRefresh && this.statusRequest) {
      return this.statusRequest;
    }

    const preferUpload =
      this.isDevicePlaying(cached) ? false : (options?.preferUploadPlane ?? false);
    const request = this.fetchStatusJsonUncached(timeoutMs, preferUpload).finally(() => {
      if (this.statusRequest === request) {
        this.statusRequest = null;
      }
    });
    this.statusRequest = request;
    return request;
  }

  private async fetchStatusJsonUncached(timeoutMs: number, preferUploadPlane = false): Promise<FirmwareStatus | null> {
    for (const { plane, url } of this.statusUrlsInPriorityOrder(preferUploadPlane)) {
      try {
        const init: RequestInit = {
          signal: AbortSignal.timeout(timeoutMs),
          cache: 'no-store',
        };
        if (!this.isCrossOriginRequest(url)) {
          init.headers = {
            'Cache-Control': 'no-cache',
            Pragma: 'no-cache',
          };
        }
        const response = await fetch(url, init);
        if (response.status === 429) {
          this.statusRateLimitedUntil = Date.now() + STATUS_RATE_LIMIT_BACKOFF_MS;
          const cached = this.lastStatus();
          const cacheAgeMs = cached ? (Date.now() - this.lastStatusAt) : Number.POSITIVE_INFINITY;
          if (cached && cacheAgeMs <= STATUS_STALE_FALLBACK_MS) {
            return cached;
          }
          continue;
        }
        if (!response.ok) continue;
        const status = (await response.json()) as FirmwareStatus;
        this.statusRateLimitedUntil = 0;
        if (plane === 'main') this.mainControlPlaneUnavailableUntil = 0;
        this.preferredStatusPlane = plane;
        if (plane === 'upload' || this.shouldPreferUploadStatus(status)) {
          this.uploadStatusFallbackUntil = Date.now() + STATUS_UPLOAD_FALLBACK_MS;
        } else {
          this.uploadStatusFallbackUntil = 0;
        }
        this.syncStatusSignals(status);
        return status;
      } catch {
        if (plane === 'main') this.noteMainControlPlaneUnavailable();
        // Try the next status plane.
      }
    }
    return null;
  }

  private statusUrlsInPriorityOrder(preferUploadPlane = false): Array<{ plane: 'main' | 'upload'; url: string }> {
    const main = { plane: 'main' as const, url: `${this.baseUrl}/api/status` };
    // Port :81 / upload plane shares the SD SPI bus with audio — never touch it while playing.
    if (this.isDevicePlaying()) {
      return [main];
    }

    const uploadPreferred =
      preferUploadPlane ||
      this.preferredStatusPlane === 'upload' ||
      Date.now() < this.uploadStatusFallbackUntil ||
      this.shouldPreferUploadStatus(this.lastStatus());

    const upload = { plane: 'upload' as const, url: `${this.uploadBaseUrl()}/api/status` };
    return uploadPreferred ? [upload, main] : [main, upload];
  }

  private shouldPreferUploadStatus(status: FirmwareStatus | null): boolean {
    const uploadState = status?.uploadState ?? 'idle';
    return ['preparing', 'receiving', 'verifying', 'finalizing'].includes(uploadState)
      || status?.httpMode === 'minimal';
  }

  private async reprobeAfterTransientFailure(): Promise<boolean> {
    const candidates = [
      this.deviceIp(),
      localStorage.getItem(DEVICE_IP_KEY) || '',
      DEFAULT_DEVICE_IP,
    ].filter((value, index, arr) => !!value && arr.indexOf(value) === index);

    for (const candidate of candidates) {
      if (await this.probe(candidate)) {
        return true;
      }
      await this.sleep(200);
    }
    return false;
  }

  private async runUploadAttempt(file: Blob | File, path: string, onProgress?: (percent: number) => void): Promise<boolean> {
    const uploadUrl = `${this.uploadBaseUrl()}/api/sd/upload?path=${encodeURIComponent(path)}`;
    const formFilename = path.split('/').pop() || ((file instanceof File) ? file.name : 'upload.bin');
    if (this.isCrossOriginRequest(uploadUrl)) {
      let stopProgressMonitor: (() => void) | null = null;
      try {
        this.preferredStatusPlane = 'upload';
        this.uploadStatusFallbackUntil = Date.now() + STATUS_UPLOAD_FALLBACK_MS;
        const formData = new FormData();
        formData.append('file', file, formFilename);
        stopProgressMonitor = onProgress
          ? this.startCrossOriginUploadProgressMonitor(path, file.size, onProgress)
          : null;
        await fetch(uploadUrl, {
          method: 'POST',
          mode: 'no-cors',
          cache: 'no-store',
          body: formData,
        });
        return true;
      } catch (error) {
        console.error('[Upload] no-cors upload failed', error);
        return false;
      } finally {
        stopProgressMonitor?.();
      }
    }

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      if (onProgress) {
        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            onProgress(Math.round((e.loaded / e.total) * 100));
          }
        });
      }
      xhr.addEventListener('load', () => resolve(xhr.status >= 200 && xhr.status < 300));
      xhr.addEventListener('error', () => {
        console.error('[Upload] XHR error event');
        resolve(false);
      });
      xhr.addEventListener('timeout', () => {
        console.error('[Upload] XHR timeout');
        resolve(false);
      });
      xhr.timeout = 0;

      const formData = new FormData();
      formData.append('file', file, formFilename);
      xhr.open('POST', uploadUrl);
      xhr.send(formData);
    });
  }

  private async waitForUploadStateToSettle(maxWaitMs = 12000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const status = await this.fetchStatusJson(3000, { forceRefresh: true, maxAgeMs: 0, preferUploadPlane: true });
      if (!status) {
        await this.sleep(300);
        continue;
      }

      const uploadState = status.uploadState ?? 'idle';
      if (!['preparing', 'receiving', 'verifying', 'finalizing'].includes(uploadState)) {
        return;
      }
      await this.sleep(400);
    }
  }

  private startCrossOriginUploadProgressMonitor(
    path: string,
    totalBytes: number,
    onProgress: (percent: number) => void
  ): () => void {
    let stopped = false;
    let lastPercent = 1;
    onProgress(lastPercent);

    void (async () => {
      await this.sleep(1200);
      while (!stopped) {
        try {
          const status = await this.fetchStatusJson(2500, {
            forceRefresh: true,
            maxAgeMs: 0,
            preferUploadPlane: false,
          });
          const percent = this.estimateCrossOriginUploadProgress(path, totalBytes, status);
          if (percent > lastPercent) {
            lastPercent = percent;
            onProgress(percent);
          }
        } catch {
          // Best-effort progress only.
        }
        if (!stopped) {
          await this.sleep(1500);
        }
      }
    })();

    return () => {
      stopped = true;
    };
  }

  private estimateCrossOriginUploadProgress(path: string, totalBytes: number, status: FirmwareStatus | null): number {
    const uploadState = status?.uploadState ?? 'idle';

    const bytesWritten = Number(status?.uploadBytesWritten ?? 0);
    const bytesExpected = Number(status?.uploadBytesExpected ?? 0);
    if (bytesWritten > 0 && (uploadState === 'receiving' || uploadState === 'verifying')) {
      const denominator = bytesExpected > 0 ? bytesExpected : totalBytes;
      if (denominator > 0) {
        return Math.max(2, Math.min(95, Math.round((bytesWritten / denominator) * 100)));
      }
    }

    const lastUploadPath = status?.lastUploadPath ?? '';
    const lastUploadBytes = Number(status?.lastUploadBytes ?? 0);
    if (lastUploadPath === path && totalBytes > 0 && lastUploadBytes > 0) {
      return Math.max(1, Math.min(95, Math.round((lastUploadBytes / totalBytes) * 100)));
    }
    if (uploadState === 'preparing') return 3;
    if (uploadState === 'receiving') return 5;
    if (uploadState === 'verifying') return 95;
    if (uploadState === 'finalizing') return 97;
    return 1;
  }

  private async waitForWritableWindow(maxWaitMs = 10000): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const status = await this.fetchStatusJson(3000);
      if (!status) {
        await this.sleep(300);
        continue;
      }

      const uploadState = status.uploadState ?? 'idle';
      const bootState = status.bootState ?? 'ready';
      const sdState = status.sdState ?? 'unknown';
      const writable = bootState !== 'booting'
        && sdState !== 'error'
        && !['preparing', 'receiving', 'verifying', 'finalizing'].includes(uploadState);
      if (writable) return true;

      await this.sleep(400);
    }
    return false;
  }

  private async verifyUploadPath(path: string, filename: string): Promise<boolean> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const lower = normalizedPath.toLowerCase();

    if (lower === '/art/cover.jpg' || lower === '/art/cover.png' || lower.startsWith('/art/')) {
      return this.verifyCoverArt(normalizedPath);
    }

    if (lower === '/data/booklet.json') {
      return this.verifyJsonUpload(normalizedPath, '/api/booklet', () => this.getBookletData());
    }

    if (lower === '/data/album_meta.json') {
      return this.verifyJsonUpload(normalizedPath, '/api/album/meta', () => this.getAlbumMeta());
    }

    if (lower.startsWith('/tracks/')) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const tracks = await this.getDeviceTracks();
        const trackIndexed = tracks.some((track) => {
          const trackName = track.filename.split('/').pop() || track.filename;
          return track.filename === normalizedPath || trackName === filename;
        });
        if (trackIndexed) return true;
        if (await this.fileExistsOnDevice(normalizedPath)) return true;
        await this.sleep(700 * (attempt + 1));
      }
      return false;
    }

    return this.fileExistsOnDevice(normalizedPath);
  }

  private async fileExistsOnDevice(path: string): Promise<boolean> {
    try {
      await this.ensureAdminUnlocked();
      const slash = path.lastIndexOf('/');
      const dir = slash > 0 ? path.slice(0, slash) : '/';
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      const response = await fetch(`${this.baseUrl}/api/sd/files?dir=${encodeURIComponent(dir)}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return false;
      const payload = await response.json();
      const files = Array.isArray(payload?.files) ? payload.files : [];
      return files.some((entry: any) => {
        const entryPath = String(entry?.path || entry?.name || '');
        const entryName = entryPath.split('/').pop() || entryPath;
        return entryPath === path || entryName === name;
      });
    } catch {
      return false;
    }
  }

  private enqueueUpload<T>(task: () => Promise<T>): Promise<T> {
    const next = this.uploadQueue.then(task, task);
    this.uploadQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async ensureAdminUnlocked(): Promise<void> {
    if (this.isAdminUnlocked) return;
    const status = this.lastStatus();
    const duid = status?.duid;
    if (!duid) return;
    for (const root of this.commandRootsInPriorityOrder()) {
      try {
        const res = await fetch(`${root}/api/admin/unlock?key=${encodeURIComponent(duid)}`);
        if (res.ok) {
          this.isAdminUnlocked = true;
          return;
        }
      } catch {
        // try next root
      }
    }
  }

  private async fetchJsonFile<T>(path: string, normalize: (raw: any) => T | null): Promise<T | null> {
    try {
      const url = `${this.baseUrl}${path}`;
      const response = await fetch(url, this.jsonReadRequestInit(url, 4000));
      if (!response.ok) return null;
      return normalize(await response.json());
    } catch {
      return null;
    }
  }

  canBrowserReadDevicePath(path: string): boolean {
    return !this.isBrowserHostileReadUrl(`${this.baseUrl}${path}`);
  }

  private jsonReadRequestInit(url: string, timeoutMs: number): RequestInit {
    const init: RequestInit = {
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    };
    if (!this.isCrossOriginRequest(url)) {
      init.headers = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
    }
    return init;
  }

  private isBrowserHostileReadUrl(url: string): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const target = new URL(url, window.location.href);
      return window.location.protocol === 'https:'
        && target.protocol === 'http:'
        && target.origin !== window.location.origin;
    } catch {
      return false;
    }
  }

  private noteMainControlPlaneUnavailable() {
    this.mainControlPlaneUnavailableUntil = Date.now() + MAIN_CONTROL_PLANE_BACKOFF_MS;
  }

  private mainControlPlaneDown(): boolean {
    return Date.now() < this.mainControlPlaneUnavailableUntil;
  }

  private commandRootsInPriorityOrder(): string[] {
    // Playback must stay on the main :80 control plane only. Hitting :81 during
    // play steals the SD bus and produces audible pops / underruns.
    if (this.isDevicePlaying()) {
      return [this.baseUrl];
    }
    const uploadRoot = this.uploadBaseUrl();
    return Array.from(new Set(
      this.mainControlPlaneDown()
        ? [uploadRoot, this.baseUrl]
        : [this.baseUrl, uploadRoot]
    ));
  }

  private recentUploadLooksSettled(path: string): boolean {
    const status = this.lastStatus();
    const uploadState = status?.uploadState ?? 'idle';
    return (status?.lastUploadPath ?? '') === path
      && Number(status?.lastUploadBytes ?? 0) > 0
      && !['preparing', 'receiving', 'verifying', 'finalizing'].includes(uploadState);
  }

  private async verifyJsonUpload<T>(
    uploadPath: string,
    readPath: string,
    readback: () => Promise<T | null>
  ): Promise<boolean> {
    if (await this.fileExistsOnDevice(uploadPath)) return true;
    if (!this.canBrowserReadDevicePath(readPath)) {
      return this.recentUploadLooksSettled(uploadPath);
    }
    return (await readback()) !== null;
  }

  private async persistJsonFile(path: string, filename: string, payload: unknown): Promise<boolean> {
    try {
      const file = new File(
        [new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })],
        filename,
        { type: 'application/json' }
      );
      return this.uploadFileToPath(file, path);
    } catch {
      return false;
    }
  }
}
