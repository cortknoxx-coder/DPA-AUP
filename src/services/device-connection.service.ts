
import { Injectable, signal, computed, inject, effect } from '@angular/core';
import { DeviceBridgeService } from './device-bridge.service';
import { DeviceBleService } from './device-ble.service';
import { DeviceWifiService } from './device-wifi.service';
import { DeviceNfcService } from './device-nfc.service';
import { ApiService } from './api.service';
import {
  DpaDeviceInfo,
  LibraryIndex,
  Album,
  Track,
  FirmwareStatus,
  DeviceCapsuleRecord,
  DeviceRuntimeStatus,
  DeviceSession,
  ConnectedAlbumPresentation,
  DeviceAudioPresentation,
  DeviceThemePresentation,
} from '../types';
import { DataService } from './data.service';
import { normalizeDeviceAlbumMetaPayload, normalizeDeviceBookletPayload } from './device-content.utils';
import { isHostedHttps } from '../dpa-device-http';
import { dpaInternalApiBaseUrl } from '../dpa-internal-api-base';

export type ConnectionStatus = 'disconnected' | 'usb' | 'bluetooth' | 'wifi';
export type RegistrationStatus = 'unregistered' | 'analyzing' | 'registered' | 'lost';
export type ConnectionAction = ConnectionStatus | 'nfc' | 'detect';
export type DeviceAccessMode =
  | 'remote_locked'
  | 'dpa_ssid'
  | 'same_wifi'
  | 'cloud_relay'
  | 'usb_bridge'
  | 'bluetooth'
  | 'simulator';

export interface ConnectionDiagnosticEvent {
  kind: 'connect_attempt' | 'connect_success' | 'connect_failure' | 'disconnect' | 'reconnect_success';
  transport: ConnectionStatus | 'detect' | 'nfc' | 'unknown';
  detail: string;
  timestamp: string;
  duid?: string;
  uptimeSeconds?: number;
  bootState?: string;
  uploadState?: string;
  httpMode?: string;
  wifiMaintenance?: string;
  failureCount?: number;
}

/** USB-helper / alternate-path messages that should not scare over a live WiFi session. */
function isOptionalPathNoise(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('local bridge')
    || lower.includes('usb helper')
    || lower.includes('usb-c')
    || lower.includes('npm run bridge')
    || lower.includes('npm run dev')
    || lower.includes('already on wifi');
}

@Injectable({
  providedIn: 'root'
})
export class DeviceConnectionService {
  private bridge = inject(DeviceBridgeService);
  private api = inject(ApiService);
  private dataService = inject(DataService);

  ble = inject(DeviceBleService);
  wifi = inject(DeviceWifiService);
  nfc = inject(DeviceNfcService);

  // --- Core State Signals ---
  connectionStatus = signal<ConnectionStatus>('disconnected');
  registrationStatus = signal<RegistrationStatus>('unregistered');
  connectionError = signal<string>('');
  /** In-progress connect status (retries). Does not fire Connection Alert toasts. */
  connectionProgress = signal<string>('');
  connectionBusy = signal<ConnectionAction | null>(null);
  /** Prefer terminal error; fall back to quiet progress text for HUD/banners. */
  connectionStatusMessage = computed(() => {
    const err = this.connectionError();
    const progress = this.connectionProgress();
    // Hide USB-helper noise while a live WiFi/USB session is already working.
    if (err && this.connectionStatus() !== 'disconnected' && isOptionalPathNoise(err)) {
      return progress;
    }
    return err || progress;
  });

  // --- Device-Sourced State ---
  deviceInfo = signal<DpaDeviceInfo | null>(null);
  deviceLibrary = signal<LibraryIndex | null>(null);
  /**
   * What the fan portal should list. Live device library first.
   * If that fetch was skipped or came back empty, use tracks already
   * synced onto the studio album (`device://` filenames).
   */
  fanLibrary = computed<LibraryIndex | null>(() => {
    const live = this.deviceLibrary();
    if (live?.tracks?.length) return live;
    const album = this.dataService.albums()?.find((entry) =>
      entry.tracks?.some((track) => String(track.trackId || '').startsWith('device://'))
    );
    if (!album) return live;
    const tracks = album.tracks
      .filter((track) => String(track.trackId || '').startsWith('device://'))
      .map((track, index) => ({
        id: track.trackId,
        albumId: album.albumId,
        title: track.title,
        durationSec: track.durationSec,
        trackNo: track.trackIndex + 1 || index + 1,
        codec: 'audio/wav',
        blobId: String(track.trackId).replace(/^device:\/\//, ''),
      }));
    if (!tracks.length) return live;
    return {
      albums: live?.albums?.length
        ? live.albums
        : [{
            id: this.deviceInfo()?.serial || album.albumId,
            title: album.title,
            artworkUrl: album.artworkUrl,
          }],
      tracks,
    };
  });
  deviceCapsules = signal<DeviceCapsuleRecord[]>([]);
  deviceRuntime = computed<DeviceRuntimeStatus | null>(() => {
    // WiFi soft-AP and USB helper both publish firmware status through DeviceWifiService.
    if (!this.deviceHttpAvailable()) return null;
    const status = this.wifi.lastStatus();
    if (!status) return null;
    return {
      bootState: status.bootState ?? 'ready',
      sdState: status.sdState ?? 'unknown',
      uploadState: status.uploadState ?? 'idle',
      degradedReason: status.degradedReason ?? '',
      httpReady: status.httpReady ?? true,
      httpMode: status.httpMode ?? 'full',
      audioVerified: status.audioVerified ?? status.player?.audioReady ?? false,
      wifiMaintenance: status.wifiMaintenance ?? 'normal',
      lastUploadPath: status.lastUploadPath ?? '',
      lastUploadBytes: status.lastUploadBytes ?? 0,
      mcu: status.mcu,
    };
  });
  deviceRuntimeMessage = computed(() => this.describeRuntime(this.deviceRuntime()));
  deviceStatus = computed<FirmwareStatus | null>(() =>
    this.deviceHttpAvailable() ? this.wifi.lastStatus() : null
  );
  connectedAlbum = computed<ConnectedAlbumPresentation | null>(() => {
    const library = this.deviceLibrary();
    const liveAlbum = library?.albums?.[0];
    const authoredAlbum = this.dataService.albums()?.[0];
    const status = this.deviceStatus();
    const hasLiveDevice = !!liveAlbum || !!status;

    if (!liveAlbum && !authoredAlbum && !status) return null;

    return {
      id: liveAlbum?.id || this.deviceInfo()?.serial || authoredAlbum?.albumId || 'device',
      title: status?.album || liveAlbum?.title || authoredAlbum?.title || 'DPA Album',
      artistName: status?.artist || authoredAlbum?.artistName || this.deviceInfo()?.serial || 'Unknown Artist',
      artworkUrl: liveAlbum?.artworkUrl || authoredAlbum?.artworkUrl || '',
      trackCount: library?.tracks?.length ?? authoredAlbum?.tracks?.length ?? 0,
      source: hasLiveDevice && authoredAlbum ? 'merged' : hasLiveDevice ? 'device' : 'portal',
    };
  });
  deviceAudio = computed<DeviceAudioPresentation | null>(() => this.wifi.audioPresentation(this.deviceStatus()));
  deviceTheme = computed<DeviceThemePresentation | null>(() => this.wifi.themePresentation(this.deviceStatus()));
  deviceBattery = computed(() => this.deviceStatus()?.battery ?? null);
  deviceStorage = computed(() => this.deviceStatus()?.storage ?? null);
  connectionDiagnostics = signal<ConnectionDiagnosticEvent[]>([]);
  wifiRecoveryActive = signal(false);
  lastDisconnectEvent = computed<ConnectionDiagnosticEvent | null>(() => {
    const events = this.connectionDiagnostics();
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i].kind === 'disconnect') return events[i];
    }
    return null;
  });
  lastDisconnectSummary = computed(() => {
    const event = this.lastDisconnectEvent();
    if (!event) return '';
    const timestamp = new Date(event.timestamp).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = [`Lost at ${timestamp}`];
    if (event.failureCount) {
      parts.push(`${event.failureCount} failed poll${event.failureCount === 1 ? '' : 's'}`);
    }
    const runtime = [event.bootState, event.uploadState, event.httpMode].filter(Boolean).join(' / ');
    if (runtime) parts.push(runtime);
    if (event.wifiMaintenance) parts.push(event.wifiMaintenance);
    return parts.join(' • ');
  });
  deviceSession = computed<DeviceSession | null>(() => {
    if (this.isSimulationMode()) {
      return {
        deviceId: 'simulator',
        transport: 'local_direct',
        reachability: 'online',
        connection: 'simulator',
        albumId: this.deviceLibrary()?.albums?.[0]?.id,
        artworkUrl: this.deviceLibrary()?.albums?.[0]?.artworkUrl,
        trackCount: this.deviceLibrary()?.tracks?.length ?? 0,
      };
    }

    const info = this.deviceInfo();
    if (!info?.serial || this.connectionStatus() === 'disconnected') return null;

    const accessMode = this.resolveDeviceAccessMode();
    const library = this.deviceLibrary();
    return {
      deviceId: info.serial,
      transport: accessMode === 'cloud_relay' ? 'cloud_relay' : 'local_direct',
      reachability: 'online',
      connection: accessMode === 'cloud_relay'
        ? 'cloud'
        : this.connectionStatus() === 'usb'
          ? 'usb'
          : this.connectionStatus() === 'wifi'
            ? 'wifi'
            : this.connectionStatus() === 'bluetooth'
              ? 'bluetooth'
              : 'unknown',
      albumId: library?.albums?.[0]?.id,
      artworkUrl: library?.albums?.[0]?.artworkUrl,
      trackCount: library?.tracks?.length ?? 0,
    };
  });
  deviceReadyForWrites = computed(() => {
    if (this.connectionStatus() === 'usb') return true;
    if (this.connectionStatus() !== 'wifi') return false;
    if (this.wifiRecoveryActive()) return false;
    const runtime = this.deviceRuntime();
    if (!runtime) return true;
    return runtime.bootState !== 'booting'
      && runtime.sdState !== 'error'
      && runtime.uploadState === 'idle';
  });
  private resolveDeviceAccessMode(): DeviceAccessMode {
    if (this.isSimulationMode()) return 'simulator';
    switch (this.connectionStatus()) {
      case 'usb':
        if (isHostedHttps() && this.bridge.usesHttpBridge()) {
          return 'cloud_relay';
        }
        return 'usb_bridge';
      case 'bluetooth':
        return 'bluetooth';
      case 'wifi': {
        const status = this.wifi.lastStatus();
        return status?.sta?.connected && !!status.sta.ip ? 'same_wifi' : 'dpa_ssid';
      }
      default:
        return 'remote_locked';
    }
  }

  // --- Derived State for UI ---
  isSnippetMode = computed(() => this.registrationStatus() !== 'registered');
  registeredDeviceId = computed(() => this.deviceInfo()?.serial ?? null);
  deviceAccessMode = computed<DeviceAccessMode>(() => this.resolveDeviceAccessMode());
  deviceHttpAvailable = computed(() =>
    this.connectionStatus() === 'wifi'
    || (this.connectionStatus() === 'usb' && this.bridge.usesLocalHelperHttp() && this.wifi.isConnected())
  );
  connectionTransportLabel = computed(() => {
    if (this.isSimulationMode()) return 'Simulator';
    if (this.connectionStatus() === 'wifi' && this.wifiRecoveryActive()) return 'WiFi Reconnecting';
    switch (this.resolveDeviceAccessMode()) {
      case 'dpa_ssid': return 'DPA SSID';
      case 'same_wifi': return 'Same WiFi LAN';
      case 'cloud_relay': return 'Cloud Relay';
      case 'usb_bridge': return 'USB-C Bridge';
      case 'bluetooth': return 'Bluetooth LE';
      default: return 'Disconnected';
    }
  });
  deviceAccessHeadline = computed(() => {
    switch (this.deviceAccessMode()) {
      case 'dpa_ssid':
        return 'Connected through the DPA SSID';
      case 'same_wifi':
        return 'Connected on the same WiFi network';
      case 'cloud_relay':
        return 'Connected through the cloud relay';
      case 'usb_bridge':
        return 'Connected through USB-C Bridge';
      case 'bluetooth':
        return 'Connected through Bluetooth';
      case 'simulator':
        return 'Simulator active';
      default:
        return 'Authenticate and connect to reveal the portal';
    }
  });
  deviceAccessDetail = computed(() => {
    const status = this.wifi.lastStatus();
    switch (this.deviceAccessMode()) {
      case 'dpa_ssid':
        return `Join ${status?.apSsid || 'the DPA WiFi network'} and pull the fan or creator session directly from the device.`;
      case 'same_wifi':
        return `The DPA is on ${status?.sta?.ssid || 'your LAN'} with IP ${status?.sta?.ip || 'unknown'}. Chrome is recommended for shared-LAN discovery and control.`;
      case 'cloud_relay':
        return 'The Vercel control plane is serving the latest authenticated device snapshot from the DPA cloud session.';
      case 'usb_bridge':
        return 'The desktop bridge is carrying the live device session, so creator and fan surfaces can stay in sync.';
      case 'bluetooth':
        return 'Bluetooth authenticated the device session. Use WiFi when you need the full live library and transfer surface.';
      case 'simulator':
        return 'Simulator mode bypasses the device gate for local testing only.';
      default:
        return 'The dashboard stays hidden until a live DPA answers over its SSID, the same WiFi network, USB-C bridge, or another confirmed transport.';
    }
  });
  connectionSummary = computed(() => {
    if (this.isSimulationMode()) return 'Simulator active';
    if (this.connectionStatus() === 'wifi') {
      const status = this.wifi.lastStatus();
      const route = this.deviceAccessMode() === 'same_wifi'
        ? `same WiFi${status?.sta?.ssid ? ` • ${status.sta.ssid}` : ''}`
        : status?.apSsid || 'DPA SSID';
      const base = `${status?.duid || status?.album || this.deviceInfo()?.serial || 'DPA connected'} • ${route}`;
      return this.wifiRecoveryActive() ? `${base} • reconnecting` : base;
    }
    if (this.connectionStatus() === 'usb') {
      const label = this.deviceInfo()?.serial || 'Bridge connected';
      return this.deviceAccessMode() === 'cloud_relay' ? `${label} • cloud relay` : label;
    }
    if (this.connectionStatus() === 'bluetooth') {
      return this.deviceInfo()?.serial || 'Bluetooth connected';
    }
    return 'No device detected';
  });

  // --- Internal State ---
  private isSimulated = signal(false);
  private wifiStatusPollTimer: ReturnType<typeof setInterval> | null = null;
  private wifiPollFailures = 0;
  private lastUploadBusy = false;
  private postUploadRecoveryInFlight = false;
  private detectConnectedDevicePromise: Promise<ConnectionStatus | null> | null = null;
  private wifiHydrationPromise: Promise<void> | null = null;
  private lastCoverSyncKey = '';
  private lastLedSyncKey = '';
  private wifiRecoveryTask: Promise<boolean> | null = null;
  private wifiRecoveryToken = 0;
  private lastSdBroken = false;

  constructor() {
    // Simulator is opt-in only — user must explicitly click "Use Simulator"
    // on the fan auth page. No auto-activation to avoid mock fallback in live paths.

    // Auto-probe device WiFi on startup so ALL portal pages (creator + fan)
    // get real data synced into DataService regardless of entry point.
    this.autoProbeConnectedDevice();

    effect(() => {
      const revision = this.wifi.contentRevision();
      const conn = this.connectionStatus();
      if (revision === 0 || (conn !== 'wifi' && conn !== 'usb')) return;
      if (conn === 'usb' && !this.wifi.isConnected()) return;
      const status = this.wifi.lastStatus();
      if (status) {
        void this.scheduleWifiHydration(status);
      }
    }, { allowSignalWrites: true });
  }

  /**
   * Background WiFi probe — if user is already on the DPA network,
   * connect and sync device data into DataService immediately.
   * Runs silently; no UI spinners or error messages.
   */
  private autoProbeConnectedDevice() {
    void this.detectConnectedDevice({ silent: true, preferCurrent: false });
  }

  async detectConnectedDevice(options?: { silent?: boolean; preferCurrent?: boolean }): Promise<ConnectionStatus | null> {
    if (this.detectConnectedDevicePromise) return this.detectConnectedDevicePromise;

    this.detectConnectedDevicePromise = (async () => {
      this.connectionBusy.set('detect');
      const silent = options?.silent === true;
      const preferCurrent = options?.preferCurrent !== false;
      const wifiDetectOptions = silent
        ? { silent: true, retryUntilConnected: true, maxAttempts: 3, retryDelayMs: 900, reason: 'startup-detect' }
        : { silent: false, retryUntilConnected: true, maxAttempts: 6, retryDelayMs: 1000, reason: 'manual-detect' };
      try {
        if (preferCurrent) {
          if (this.connectionStatus() === 'wifi' && await this.refreshWifiConnection(true)) {
            return 'wifi';
          }
          if (this.connectionStatus() === 'usb' && await this.refreshBridgeConnection(true)) {
            return 'usb';
          }
        }

        if (await this.connectViaWifi(undefined, wifiDetectOptions)) {
          return 'wifi';
        }

        if (await this.connectToBridge({ silent: true })) {
          return 'usb';
        }

        if (!silent) {
          this.connectionError.set('No connected DPA was detected yet. If the device is already attached, try Refresh Detection or choose a specific method below.');
        }
        return null;
      } finally {
        this.connectionBusy.set(null);
        this.detectConnectedDevicePromise = null;
      }
    })();

    return this.detectConnectedDevicePromise;
  }

  private async refreshWifiConnection(silent = false): Promise<boolean> {
    try {
      const ok = await this.wifi.getStatus().then(() => true).catch(() => false);
      if (!ok) return false;
      this.wifiRecoveryActive.set(false);
      this.connectionStatus.set('wifi');
      const status = this.wifi.lastStatus();
      if (status) {
        this.updateDeviceInfoFromStatus(status);
        this.registrationStatus.set('registered');
        this.lastUploadBusy = this.isUploadBusy(status);
        void this.scheduleWifiHydration(status);
      }
      this.startWifiStatusPolling();
      return true;
    } catch {
      if (!silent && this.connectionStatus() === 'wifi') {
        this.connectionError.set('Connected WiFi session could not be refreshed. Rejoin the DPA network and retry.');
      }
      return false;
    }
  }

  private async refreshBridgeConnection(silent = false): Promise<boolean> {
    try {
      if (!this.bridge.isConnected()) return false;
      this.cancelWifiRecovery();
      this.connectionError.set('');
      this.stopWifiStatusPolling();
      if (this.ble.isConnected()) this.ble.disconnect();

      // USB bridge RPC lists the library, but play/pause/volume still need the
      // firmware HTTP API. Keep DeviceWifiService locked to the local helper.
      const controlsReady = await this.wifi.attachLocalHelperControlPlane();
      if (!controlsReady && this.wifi.isConnected()) {
        this.wifi.disconnect();
      }

      this.connectionStatus.set('usb');
      this.isSimulated.set(false);
      await this.checkDevice();
      const ok = this.connectionStatus() === 'usb' && !!this.deviceInfo();
      if (ok && controlsReady) {
        const status = this.wifi.lastStatus();
        if (status) {
          this.updateDeviceInfoFromStatus(status);
          void this.scheduleWifiHydration(status);
        }
        this.startWifiStatusPolling();
      }
      return ok;
    } catch {
      if (!silent) {
        this.connectionError.set('The USB-C bridge is reachable, but the attached DPA did not answer cleanly.');
      }
      return false;
    }
  }

  private async attemptWifiConnection(ip?: string): Promise<boolean> {
    if (!ip && this.connectionStatus() === 'wifi' && await this.refreshWifiConnection(true)) {
      return true;
    }
    const success = ip ? await this.wifi.probe(ip) : await this.wifi.autoConnect();
    if (!success) return false;

    this.stopWifiStatusPolling();
    if (this.bridge.isConnected()) this.bridge.disconnect();
    if (this.ble.isConnected()) this.ble.disconnect();
    this.wifiRecoveryActive.set(false);
    this.connectionError.set('');
    this.connectionStatus.set('wifi');
    this.isSimulated.set(false);

    const status = this.wifi.lastStatus();
    if (status) {
      this.updateDeviceInfoFromStatus(status);
      this.registrationStatus.set('registered');
      this.lastUploadBusy = this.isUploadBusy(status);
      void this.scheduleWifiHydration(status);
    }
    this.startWifiStatusPolling();
    return true;
  }

  // --- USB Bridge Connection ---

  async connectToBridge(options?: { silent?: boolean }): Promise<boolean> {
    this.connectionError.set('');
    if (await this.refreshBridgeConnection(true)) {
      return true;
    }

    const connected = await this.bridge.connect();
    if (connected) {
      return this.refreshBridgeConnection(options?.silent === true);
    }
    if (!options?.silent) {
      // Already on WiFi? USB is optional — don't paint a red failure over a working session.
      if (this.connectionStatus() === 'wifi') {
        this.connectionError.set('');
        this.connectionProgress.set('Already on WiFi — USB is optional. Restart with npm run dev if you still want USB.');
        return false;
      }
      this.connectionError.set(
        'USB helper is not running. Stop the portal, run npm run dev once (it starts WiFi + USB together), then retry — or just use WiFi Direct.'
      );
    }
    return false;
  }

  // --- BLE Connection ---

  async connectViaBle(): Promise<boolean> {
    this.connectionError.set('');
    if (!this.ble.isSupported) {
      this.connectionError.set('Web Bluetooth is not supported in this browser. Use Chrome, Edge, or Opera.');
      return false;
    }

    const success = await this.ble.connect();
    if (success) {
      this.cancelWifiRecovery();
      this.connectionError.set('');
      this.connectionStatus.set('bluetooth');
      this.isSimulated.set(false);

      const info = this.ble.getDeviceInfo();
      if (info) {
        this.deviceInfo.set(info);
        this.registrationStatus.set('registered');
        await this.refreshWifiLibrary();
      }
      return true;
    }
    this.connectionError.set('Bluetooth connection failed. Keep the device nearby and try again.');
    return false;
  }

  // --- WiFi Connection ---

  async connectViaWifi(
    ip?: string,
    options?: {
      silent?: boolean;
      retryUntilConnected?: boolean;
      maxAttempts?: number;
      retryDelayMs?: number;
      reason?: string;
      /** After WiFi fails, try the local USB-C / desktop helper (default: yes for manual connects). */
      fallbackToUsb?: boolean;
    }
  ): Promise<boolean> {
    this.connectionError.set('');
    this.connectionProgress.set('');
    const retryUntilConnected = options?.retryUntilConnected ?? options?.silent !== true;
    // Cap manual retries — 20× probe loops made the creator gate feel like a full UI restart every ~5s.
    const maxAttempts = retryUntilConnected ? (options?.maxAttempts ?? (options?.silent ? 3 : 5)) : 1;
    const retryDelayMs = options?.retryDelayMs ?? 1500;
    const fallbackToUsb = options?.fallbackToUsb ?? options?.silent !== true;

    this.recordConnectionEvent('connect_attempt', 'Starting WiFi connection attempt.', 'wifi');

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const success = await this.attemptWifiConnection(ip);
        if (success) {
          this.connectionProgress.set('');
          this.recordConnectionEvent(
            attempt === 1 ? 'connect_success' : 'reconnect_success',
            attempt === 1
              ? 'WiFi connection established.'
              : `WiFi connection recovered after ${attempt} attempts.`,
            'wifi'
          );
          return true;
        }

        if (attempt >= maxAttempts || !retryUntilConnected) {
          break;
        }

        if (!options?.silent) {
          // Progress only — keep connectionError empty so toasts/animations do not re-fire each attempt.
          this.connectionProgress.set(
            `Still trying to reach the DPA over WiFi. Attempt ${attempt + 1}/${maxAttempts}. Stay on the DPA network until the device answers.`
          );
        }
        await this.sleep(retryDelayMs);
      }

      this.recordConnectionEvent(
        'connect_failure',
        `WiFi connection did not complete after ${maxAttempts} attempt${maxAttempts === 1 ? '' : 's'}.`,
        'wifi'
      );

      if (fallbackToUsb) {
        if (!options?.silent) {
          this.connectionProgress.set('WiFi failed — trying USB-C / desktop helper…');
        }
        const usbOk = await this.connectToBridge({ silent: true });
        if (usbOk) {
          this.connectionError.set('');
          this.recordConnectionEvent(
            'reconnect_success',
            'Fell back to USB-C / desktop helper after WiFi failure.',
            'usb'
          );
          return true;
        }
      }

      if (!options?.silent) {
        this.connectionError.set(
          'Could not reach the DPA over WiFi. Join the DPA WiFi network on this computer, then tap WiFi Direct again. (USB works automatically when you start with npm run dev.)'
        );
      }
      return false;
    } finally {
      this.connectionProgress.set('');
    }
  }

  // --- NFC Tap (reads DUID, then connects via WiFi or BLE) ---

  async connectViaNfc(): Promise<boolean> {
    this.connectionError.set('');
    const duid = await this.nfc.startScan();
    if (!duid) {
      if (this.nfc.lastError()) {
        this.connectionError.set(this.nfc.lastError()!);
      }
      return false;
    }

    // NFC authenticated — WiFi first (with USB helper fallback), then BLE.
    const wifiOk = await this.connectViaWifi(undefined, { fallbackToUsb: true, maxAttempts: 3 });
    if (wifiOk) return true;

    const bleOk = await this.connectViaBle();
    if (bleOk) return true;

    this.connectionError.set(
      `Found device ${duid} via NFC but could not finish connecting. Join the DPA WiFi and tap WiFi Direct, or restart with npm run dev and try USB-C.`
    );
    return false;
  }

  // --- Simulator ---

  toggleSimulator() {
    if (this.isSimulated()) {
      this.disconnectDevice();
      return;
    }

    this.isSimulated.set(true);
    this.connectionStatus.set('usb');
    this.deviceInfo.set({ serial: 'DPA-SIM-1234', model: 'SIMULATOR', firmwareVersion: '1.0', capabilities: ['USB'], pubkeyB64: '' });
    this.registrationStatus.set('registered'); // Auto-register in sim mode
    this.populateMockLibrary();
    console.warn('DPA Bridge unavailable. Entering Simulator Mode.');
  }

  private async checkDevice() {
    if (this.isSimulationMode() || !this.bridge.isConnected()) return;
    try {
      const info = await this.bridge.getDeviceInfo();
      this.deviceInfo.set(info);

      const library = await this.bridge.listLibrary();
      this.deviceLibrary.set(library);
      this.syncBridgeLibraryIntoDataService(info, library);

      if (info.serial) {
        this.registrationStatus.set('registered');
      }
    } catch (e) {
      console.error('Failed to get device info/library', e);
      this.disconnectDevice({ expected: false, reason: 'USB bridge lost the device during refresh.' });
    }
  }

  private syncBridgeLibraryIntoDataService(info: DpaDeviceInfo, library: LibraryIndex | null) {
    if (!library) return;
    const firstAlbum = this.dataService.albums()[0];
    const resolvedAlbumId = library.albums?.[0]?.id || firstAlbum?.albumId;
    if (!resolvedAlbumId) return;
    this.dataService.syncAlbumFromDevice(resolvedAlbumId, {
      artistName: info.serial || undefined,
      title: library.albums?.[0]?.title || undefined,
      artworkUrl: library.albums?.[0]?.artworkUrl,
      tracks: (library.tracks || []).map((track) => ({
        title: track.title,
        durationSec: Math.max(0, Number(track.durationSec || 0)),
        filename: track.blobId,
      })),
    });
  }

  disconnectDevice(options?: { expected?: boolean; reason?: string }) {
    const expected = options?.expected !== false;
    const currentStatus = this.connectionStatus();
    if (!expected) {
      this.recordConnectionEvent('disconnect', options?.reason || 'Device transport disconnected unexpectedly.', currentStatus, this.wifiPollFailures || undefined);
    }

    this.wifi.stopCloudAnalyticsRelay();
    if (this.ble.isConnected()) this.ble.disconnect();
    if (this.wifi.isConnected()) this.wifi.disconnect();
    if (this.bridge.isConnected()) this.bridge.disconnect();
    if (this.nfc.isScanning()) this.nfc.stopScan();
    this.cancelWifiRecovery();
    this.stopWifiStatusPolling();

    this.connectionStatus.set('disconnected');
    this.connectionProgress.set('');
    if (expected) {
      this.connectionError.set('');
    }
    this.isSimulated.set(false);
    this.deviceInfo.set(null);
    this.deviceLibrary.set(null);
    this.deviceCapsules.set([]);
    this.registrationStatus.set('unregistered');
    this.wifiHydrationPromise = null;
  }

  private populateMockLibrary() {
    const mockAlbum = this.dataService.albums().find(a => a.id === '1');
    if (!mockAlbum) return;

    const libraryIndex: LibraryIndex = {
      albums: [
        {
          id: mockAlbum.albumId,
          title: mockAlbum.title,
          artworkUrl: `https://picsum.photos/seed/${mockAlbum.albumId}/400/400`
        }
      ],
      tracks: mockAlbum.tracks.map((track: Track) => ({
        id: track.trackId,
        albumId: track.albumId,
        title: track.title,
        durationSec: track.durationSec,
        trackNo: track.trackIndex + 1,
        codec: 'audio/wav',
        blobId: `mock://${track.trackId}`,
      }))
    };
    this.deviceLibrary.set(libraryIndex);
  }

  private async refreshWifiLibrary() {
    const existing = this.deviceLibrary();
    // Mid-play refreshes steal the SD bus (pops) and were wiping artwork / track lists.
    if (this.wifi.isDevicePlaying()) {
      return;
    }

    const tracks = await this.wifi.getDeviceTracks();
    const expectedTrackCount = Math.max(0, Number(this.wifi.lastStatus()?.storage?.trackCount || 0));
    // Keep a fuller existing library if status trackCount is ahead of a partial list.
    if (
      tracks.length > 0
      && expectedTrackCount > tracks.length
      && (existing?.tracks?.length ?? 0) >= expectedTrackCount
    ) {
      return;
    }
    // Never replace a good library with an empty fetch.
    if (tracks.length === 0) {
      return;
    }
    const duid = this.deviceInfo()?.serial ?? 'DPA';
    // Use device-reported metadata when available, fall back to DataService
    const status = this.wifi.lastStatus();
    const creatorAlbum = this.dataService.albums()?.[0];
    const rawAlbum = (status?.album || '').trim();
    const placeholderAlbum =
      /^dpa-test/i.test(status?.duid || '') || /^test album$/i.test(rawAlbum);
    const albumTitle = (!placeholderAlbum && rawAlbum) || creatorAlbum?.title || 'DPA Album';
    const coverPath = await this.wifi.resolveAvailableCoverArtPath();
    // Prefer an in-memory data URL so later playback never re-fetches /api/art.
    const cachedCover = coverPath ? await this.wifi.cacheCoverDataUrl(coverPath) : this.wifi.preferredCoverArtUrl();
    const albumArt = cachedCover
      || (coverPath ? this.wifi.coverArtUrl(coverPath) : '')
      || existing?.albums?.[0]?.artworkUrl
      || this.wifi.preferredCoverArtUrl();
    this.deviceLibrary.set({
      albums: [
        {
          id: duid,
          title: albumTitle,
          artworkUrl: albumArt,
        },
      ],
      tracks: tracks.map(t => ({
        id: `${duid}:${t.index}`,
        albumId: duid,
        title: t.title,
        durationSec: Math.max(0, Math.round(t.durationMs / 1000)),
        trackNo: t.index + 1,
        codec: t.format === 'dpa' ? 'audio/dpa' : 'audio/wav',
        blobId: t.filename,
      })),
    });
  }

  async refreshDeviceCapsules() {
    if (this.connectionStatus() !== 'wifi') {
      this.deviceCapsules.set([]);
      return;
    }
    if (!this.wifi.canBrowserReadDevicePath('/api/capsules')) {
      this.deviceCapsules.set([]);
      return;
    }
    try {
      this.deviceCapsules.set(await this.wifi.getCapsules());
    } catch {
      this.deviceCapsules.set([]);
    }
  }

  async syncConnectedWifiState(): Promise<boolean> {
    if (this.connectionStatus() !== 'wifi') return false;
    try {
      const status = await this.wifi.getStatus({ forceRefresh: true, maxAgeMs: 0, timeoutMs: 4000 });
      this.updateDeviceInfoFromStatus(status);
      this.registrationStatus.set('registered');
      this.lastUploadBusy = this.isUploadBusy(status);
      await this.runPostUploadRecovery(status);
      return true;
    } catch {
      return false;
    }
  }

  private async fetchDeviceCoverDataUrl(): Promise<string | undefined> {
    const coverPath = await this.wifi.resolveAvailableCoverArtPath();
    if (!coverPath) return undefined;
    try {
      const response = await fetch(this.wifi.coverArtUrl(coverPath), { cache: 'no-store' });
      if (!response.ok) return undefined;
      const blob = await response.blob();
      if (blob.size < 2048) return undefined;
      if (blob.type && !blob.type.startsWith('image/')) return undefined;
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string') resolve(reader.result);
          else reject(new Error('Cover art did not decode into a data URL.'));
        };
        reader.onerror = () => reject(reader.error || new Error('Cover art read failed.'));
        reader.readAsDataURL(blob);
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Pull device metadata + tracks into DataService so all portal components
   * (fan-home, fan-album-detail, capsules, etc.) display real data instead of mock.
   */
  private async syncDeviceIntoDataService(status: FirmwareStatus) {
    // Tracks / booklet / album meta / cover all open the SD card. Doing that
    // mid-play shares the SPI bus with I2S and causes audible pops.
    if (this.wifi.isDevicePlaying(status) || this.wifi.isDevicePlaying()) {
      return;
    }
    try {
      const tracks = await this.wifi.getDeviceTracks();
      const canReadBooklet = this.wifi.canBrowserReadDevicePath('/api/booklet');
      const canReadAlbumMeta = this.wifi.canBrowserReadDevicePath('/api/album/meta');
      const bookletPayload = canReadBooklet ? await this.wifi.getBookletData() : null;
      const albumMetaPayload = canReadAlbumMeta ? await this.wifi.getAlbumMeta() : null;
      let coverDataUrl: string | undefined;
      const coverKey = this.coverSyncKey(status);
      if (coverKey && coverKey !== this.lastCoverSyncKey) {
        coverDataUrl = await this.fetchDeviceCoverDataUrl();
        if (coverDataUrl) {
          this.lastCoverSyncKey = coverKey;
        }
      }
      const firstAlbum = this.dataService.albums()?.[0];
      if (!firstAlbum) return;

      const booklet = normalizeDeviceBookletPayload(bookletPayload);
      const albumMeta = normalizeDeviceAlbumMetaPayload(albumMetaPayload);
      const expectedTrackCount = Math.max(0, Number(status?.storage?.trackCount || 0));
      const hasCompleteTrackList = tracks.length > 0 && (expectedTrackCount <= 1 || tracks.length >= expectedTrackCount);
      const sdUnavailable =
        status.sdState === 'error'
        || status.degradedReason === 'sd_unavailable';
      const existingTrackCount = firstAlbum.tracks?.length ?? 0;
      // NEVER wipe a studio album to [] when SD is down or the device returns
      // an empty list (trackCount=0 during sd_unavailable used to erase hours of work).
      const shouldReplaceTracks =
        !sdUnavailable
        && hasCompleteTrackList
        && tracks.length > 0
        && (existingTrackCount === 0 || tracks.length >= existingTrackCount || expectedTrackCount > 0);

      // Never let placeholder / mock device identity overwrite creator-authored album fields.
      // (Cloud UI tests historically answered as DPA-TEST + "Test Album".)
      const deviceTitle = (status.album || '').trim();
      const deviceArtist = (status.artist || '').trim();
      const looksLikePlaceholder =
        /^dpa-test/i.test(status.duid || '') ||
        /^test album$/i.test(deviceTitle) ||
        /^test artist$/i.test(deviceArtist) ||
        /^test track$/i.test(status.player?.trackTitle || '');

      this.dataService.syncAlbumFromDevice(firstAlbum.albumId, {
        artistName: looksLikePlaceholder ? undefined : (deviceArtist || undefined),
        title: looksLikePlaceholder ? undefined : (deviceTitle || undefined),
        artworkUrl: coverDataUrl,
        ...(shouldReplaceTracks ? {
          tracks: tracks.map(t => ({
            title: t.title,
            durationSec: Math.max(0, Math.round(t.durationMs / 1000)),
            filename: t.filename,
          })),
        } : {}),
        description: booklet?.description,
        lyrics: booklet?.lyrics,
        booklet: booklet?.booklet,
        genre: albumMeta?.genre,
        recordLabel: albumMeta?.recordLabel,
        copyright: albumMeta?.copyright,
        releaseDate: albumMeta?.releaseDate,
        upcCode: albumMeta?.upcCode,
        parentalAdvisory: albumMeta?.parentalAdvisory,
      });
    } catch {
      // best effort — DataService retains existing data on failure
    }
  }

  /**
   * Auto-sync LED playback colors from the device's cover art.
   * Fetches /art/cover.jpg from the device, extracts 2 dominant vibrant colors,
   * and pushes them as play_color + gradEnd so the VU patterns match the album.
   * Runs automatically on WiFi connect from any page.
   */
  private async syncLedColorsFromCover(status?: FirmwareStatus): Promise<void> {
    const effectiveStatus = status ?? this.wifi.lastStatus();
    if (effectiveStatus?.player?.playing) {
      // Keep cover-art reads and theme writes off the hot playback path.
      return;
    }
    const syncKey = this.coverSyncKey(effectiveStatus);
    if (syncKey && syncKey === this.lastLedSyncKey) return;
    const coverPath = await this.wifi.resolveAvailableCoverArtPath();
    if (!coverPath) return;

    const url = this.wifi.coverArtUrl(coverPath);
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        if (!ctx) { reject('no ctx'); return; }
        ctx.drawImage(img, 0, 0);
        resolve(c.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = reject;
      img.src = url;
    });

    // Extract dominant vibrant colors (same algo as album-metadata component)
    const [primary, secondary] = await this.extractCoverColors(dataUrl);
    await this.wifi.pushTheme({
      led: { playback: { color: primary, pattern: 'vu_classic' } },
    } as any, undefined, secondary);
    if (syncKey) this.lastLedSyncKey = syncKey;
    console.log(`[AUTO-LED] Synced album colors from device cover: ${primary} / ${secondary}`);
  }

  private async cloudCheckIn(status: FirmwareStatus): Promise<void> {
    const apiBase = dpaInternalApiBaseUrl();
    if (!apiBase) return;
    const duid = status.duid || this.deviceInfo()?.serial || '';
    if (!duid) return;
    try {
      // /api/analytics reads SD — skip it while a track is playing.
      const analytics = this.wifi.isDevicePlaying(status) ? [] : await this.wifi.getAnalytics();
      const body: Record<string, any> = {
        duid,
        firmware: status.ver || '',
        label: status.album || status.name || '',
        status: {
          bootState: status.bootState,
          sdState: status.sdState,
          uploadState: status.uploadState,
          freeHeapBytes: status.mcu?.freeHeapBytes,
          uptime: status.uptime_s,
          trackCount: status.storage?.trackCount,
        },
        analytics: { tracks: analytics },
      };
      await fetch(`${apiBase}/device/check-in`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      // best effort
    }
  }

  private scheduleWifiHydration(status: FirmwareStatus): Promise<void> {
    if (this.wifiHydrationPromise) return this.wifiHydrationPromise;

    this.wifiHydrationPromise = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      const playing = this.wifi.isDevicePlaying(status) || this.wifi.isDevicePlaying();
      // While playing: keep soft-AP + SD almost idle. No tracks/booklet/art/analytics.
      if (playing) {
        void this.cloudCheckIn(status);
        return;
      }
      await this.refreshWifiLibrary();
      await this.refreshDeviceCapsules();
      await this.syncDeviceIntoDataService(status);
      // Cache cover as a data URL BEFORE the next play so Fan UI never hits /api/art mid-song.
      void this.wifi.cacheCoverDataUrl();
      await this.syncLedColorsFromCover(status);
      this.wifi.startCloudAnalyticsRelay();
      void this.cloudCheckIn(status);
    })().finally(() => {
      this.wifiHydrationPromise = null;
    });

    return this.wifiHydrationPromise;
  }

  private coverSyncKey(status: FirmwareStatus | null | undefined): string {
    if (!status) return '';
    const coverBytes = Number(status.coverBytes ?? 0);
    if (coverBytes <= 0) return '';
    return `${status.duid || 'DPA'}|${coverBytes}`;
  }

  /** Extract 2 dominant vibrant colors from a data URL via canvas sampling. */
  private extractCoverColors(dataUrl: string): Promise<[string, string]> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const sz = 64;
        const c = document.createElement('canvas');
        c.width = sz; c.height = sz;
        const ctx = c.getContext('2d');
        if (!ctx) { resolve(['#0088ff', '#ff6600']); return; }
        ctx.drawImage(img, 0, 0, sz, sz);
        const px = ctx.getImageData(0, 0, sz, sz).data;

        const buckets: { r: number; g: number; b: number; count: number }[] = [];
        for (let i = 0; i < px.length; i += 4) {
          const r = px[i], g = px[i + 1], b = px[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          if (mx === 0 || (mx - mn) / mx < 0.25 || mx / 255 < 0.15) continue;
          const qr = (r >> 4) << 4, qg = (g >> 4) << 4, qb = (b >> 4) << 4;
          let found = false;
          for (const bk of buckets) {
            if (Math.abs(bk.r - qr) < 32 && Math.abs(bk.g - qg) < 32 && Math.abs(bk.b - qb) < 32) {
              bk.r = (bk.r * bk.count + r) / (bk.count + 1);
              bk.g = (bk.g * bk.count + g) / (bk.count + 1);
              bk.b = (bk.b * bk.count + b) / (bk.count + 1);
              bk.count++;
              found = true;
              break;
            }
          }
          if (!found) buckets.push({ r, g, b, count: 1 });
        }
        buckets.sort((a, b) => b.count - a.count);
        const hex = (v: { r: number; g: number; b: number }) =>
          '#' + [v.r, v.g, v.b].map(n => Math.round(n).toString(16).padStart(2, '0')).join('');
        const primary = buckets[0] || { r: 0, g: 136, b: 255 };
        let secondary = buckets[1] || primary;
        for (let j = 1; j < buckets.length; j++) {
          if (Math.abs(buckets[j].r - primary.r) + Math.abs(buckets[j].g - primary.g) + Math.abs(buckets[j].b - primary.b) > 100) {
            secondary = buckets[j]; break;
          }
        }
        resolve([hex(primary), hex(secondary)]);
      };
      img.onerror = () => resolve(['#0088ff', '#ff6600']);
      img.src = dataUrl;
    });
  }

  private recordConnectionEvent(
    kind: ConnectionDiagnosticEvent['kind'],
    detail: string,
    transport: ConnectionDiagnosticEvent['transport'] = 'unknown',
    failureCount?: number,
  ) {
    const status = this.wifi.lastStatus();
    const nextEvent: ConnectionDiagnosticEvent = {
      kind,
      transport,
      detail,
      timestamp: new Date().toISOString(),
      duid: status?.duid || this.deviceInfo()?.serial,
      uptimeSeconds: typeof status?.uptime_s === 'number' ? status.uptime_s : undefined,
      bootState: status?.bootState,
      uploadState: status?.uploadState,
      httpMode: status?.httpMode,
      wifiMaintenance: status?.wifiMaintenance,
      failureCount,
    };
    if (kind === 'disconnect' || kind === 'connect_failure') {
      console.warn('[DPA connection]', nextEvent);
    }
    this.connectionDiagnostics.update(events => [...events.slice(-24), nextEvent]);
  }

  private cancelWifiRecovery() {
    this.wifiRecoveryToken += 1;
    this.wifiRecoveryTask = null;
    this.wifiRecoveryActive.set(false);
  }

  private startBackgroundWifiRecovery(reason: string) {
    if (this.wifiRecoveryTask) return;

    const token = ++this.wifiRecoveryToken;
    this.connectionError.set(`DPA link dropped. ${reason} Retrying automatically until the device answers again.`);

    const task = (async () => {
      let attempts = 0;
      while (token === this.wifiRecoveryToken && this.connectionStatus() === 'disconnected') {
        attempts += 1;
        const recovered = await this.attemptWifiConnection();
        if (token !== this.wifiRecoveryToken) return false;
        if (recovered) {
          this.recordConnectionEvent('reconnect_success', `Recovered WiFi after ${attempts} background attempt(s).`, 'wifi');
          this.connectionError.set('');
          return true;
        }
        // Every other miss, also try the local USB / desktop helper.
        if (attempts % 2 === 0) {
          const usbOk = await this.connectToBridge({ silent: true });
          if (token !== this.wifiRecoveryToken) return false;
          if (usbOk) {
            this.recordConnectionEvent('reconnect_success', `Recovered over USB helper after ${attempts} attempt(s).`, 'usb');
            this.connectionError.set('');
            return true;
          }
        }
        await this.sleep(2000);
      }
      return false;
    })().finally(() => {
      if (this.wifiRecoveryTask === task) {
        this.wifiRecoveryTask = null;
      }
    });

    this.wifiRecoveryTask = task;
  }

  private sleep(ms: number) {
    return new Promise<void>(resolve => window.setTimeout(resolve, ms));
  }

  async registerDevice(deviceId: string): Promise<boolean> {
    this.registrationStatus.set('analyzing');

    return new Promise((resolve) => {
      setTimeout(async () => {
        if (this.deviceInfo()?.serial !== deviceId) {
          this.registrationStatus.set('unregistered');
          resolve(false);
          return;
        }

        try {
          await this.api.claimDevice({
            serial: this.deviceInfo()?.serial,
            attestation: 'signed_nonce_goes_here'
          });

          this.registrationStatus.set('registered');
          resolve(true);
        } catch (e) {
          console.error("Failed to claim device with backend", e);
          this.registrationStatus.set('unregistered');
          resolve(false);
        }
      }, 2000);
    });
  }

  unregisterDevice() {
    this.registrationStatus.set('unregistered');
  }

  reportLost() {
    this.registrationStatus.set('lost');
  }

  // --- Mock methods for unregister flow ---
  verifyEmail(email: string): Promise<boolean> { return new Promise(r => setTimeout(() => r(email.includes('@')), 1000)); }
  sendDeviceIdReminder(email: string): Promise<void> { return new Promise(r => setTimeout(r, 1000)); }

  isSimulationMode() {
    return this.isSimulated();
  }

  private updateDeviceInfoFromStatus(status: FirmwareStatus) {
    const next = {
      serial: status.duid,
      model: status.name,
      firmwareVersion: status.ver,
      capabilities: ['audio', 'portal', 'mesh'] as string[],
      pubkeyB64: '',
    };
    const prev = this.deviceInfo();
    if (
      prev
      && prev.serial === next.serial
      && prev.model === next.model
      && prev.firmwareVersion === next.firmwareVersion
    ) {
      return;
    }
    this.deviceInfo.set(next);
  }

  private startWifiStatusPolling() {
    this.stopWifiStatusPolling();
    this.wifiRecoveryActive.set(false);
    this.wifiPollFailures = 0;
    this.scheduleNextWifiStatusPoll();
  }

  private stopWifiStatusPolling() {
    if (this.wifiStatusPollTimer) {
      clearTimeout(this.wifiStatusPollTimer);
      this.wifiStatusPollTimer = null;
    }
    this.wifiPollFailures = 0;
  }

  private wifiStatusPollDelayMs(): number {
    const status = this.wifi.lastStatus();
    // Bible: throttle background work during playback — soft-AP HTTP still
    // steals cycles from I2S even when /api/status itself avoids SD opens.
    // Use the quiet window only. A stale player.playing bit must not keep
    // the fan song list from loading after the track has stopped.
    if (this.wifi.isDevicePlaying()) return 60000;
    if (this.isUploadBusy(status)) return 1500;
    if (status?.mcu?.lowMemory) return 8000;
    return 4000;
  }

  private shouldPollHttpDeviceStatus(): boolean {
    const conn = this.connectionStatus();
    if (conn === 'wifi') return true;
    return conn === 'usb' && this.wifi.isConnected();
  }

  private scheduleNextWifiStatusPoll() {
    if (!this.shouldPollHttpDeviceStatus()) return;
    if (this.wifiStatusPollTimer) {
      clearTimeout(this.wifiStatusPollTimer);
    }
    this.wifiStatusPollTimer = setTimeout(() => {
      void this.pollWifiStatus();
    }, this.wifiStatusPollDelayMs());
  }

  private async pollWifiStatus() {
    if (!this.shouldPollHttpDeviceStatus()) {
      this.stopWifiStatusPolling();
      return;
    }

    const onUsbHelper = this.connectionStatus() === 'usb';

    try {
      const playing = this.wifi.isDevicePlaying();
      // Bible — Tiny AP: while I2S is streaming, do NOT hit soft-AP at all.
      // Status HTTP still steals CPU from the audio task and causes pops even
      // when the handler itself avoids SD.open. Progress comes from local timer.
      if (playing) {
        this.wifiPollFailures = 0;
        this.scheduleNextWifiStatusPoll();
        return;
      }
      const status = await this.wifi.getStatus({
        maxAgeMs: 4000,
        timeoutMs: 5000,
      });
      this.wifiPollFailures = 0;
      this.wifiRecoveryActive.set(false);
      this.connectionError.set('');
      this.updateDeviceInfoFromStatus(status);

      // SD remount is a power-cycle job — never auto-remount from the portal.
      // Calling /api/sd/remount (or timing out on it) during boot made the DPA
      // look like it took forever to come up and could thrash a recovering card.
      const sdBroken = (status.sdState === 'error' || status.degradedReason === 'sd_unavailable');
      const sdJustHealed = this.lastSdBroken && !sdBroken;
      this.lastSdBroken = sdBroken;

      const uploadBusy = this.isUploadBusy(status);
      const libraryEmpty = !this.deviceLibrary()?.tracks?.length;
      const deviceHasTracks = Number(status.storage?.trackCount || 0) > 0;
      const stillBooting = status.bootState === 'booting';
      // Never refresh library/capsules/art while audio is playing — those SD reads pop.
      // Also stay quiet while the DPA is still powering up (SD/WiFi/HTTP).
      // Always re-hydrate after SD recovers so studio tracks return.
      if (
        !playing
        && !sdBroken
        && !stillBooting
        && (
          sdJustHealed
          || (this.lastUploadBusy && !uploadBusy)
          || !this.deviceLibrary()
          || (deviceHasTracks && libraryEmpty)
        )
      ) {
        await this.runPostUploadRecovery(status);
      }
      this.lastUploadBusy = uploadBusy;
    } catch {
      this.wifiPollFailures += 1;
      if (this.wifiPollFailures < 4) {
        this.scheduleNextWifiStatusPoll();
        return;
      }
      if (this.wifiPollFailures === 4) {
        this.wifiRecoveryActive.set(true);
        this.recordConnectionEvent(
          'disconnect',
          'Status polling stopped getting answers from the DPA and active recovery started.',
          onUsbHelper ? 'usb' : 'wifi',
          this.wifiPollFailures
        );
      }

      this.connectionError.set(
        onUsbHelper
          ? 'USB helper stopped answering device HTTP controls. Keeping the last known device UI on screen while reconnect attempts continue.'
          : 'DPA WiFi stopped answering. Keeping the last known device UI on screen while reconnect attempts continue.'
      );

      const recovered = onUsbHelper
        ? await this.wifi.attachLocalHelperControlPlane()
        : await this.wifi.autoConnect();
      if (recovered) {
        if (!onUsbHelper) {
          this.connectionStatus.set('wifi');
        }
        const status = this.wifi.lastStatus();
        this.wifiPollFailures = 0;
        this.wifiRecoveryActive.set(false);
        this.connectionError.set('');
        this.recordConnectionEvent(
          'reconnect_success',
          onUsbHelper
            ? 'Recovered USB helper HTTP controls during active status polling.'
            : 'Recovered WiFi during active status polling.',
          onUsbHelper ? 'usb' : 'wifi'
        );
        if (status) {
          this.updateDeviceInfoFromStatus(status);
          await this.runPostUploadRecovery(status);
          this.lastUploadBusy = this.isUploadBusy(status);
        }
        this.scheduleNextWifiStatusPoll();
        return;
      }
    }
    this.scheduleNextWifiStatusPoll();
  }

  private async runPostUploadRecovery(status: FirmwareStatus) {
    if (this.postUploadRecoveryInFlight) return;
    if (this.wifi.isDevicePlaying(status) || this.wifi.isDevicePlaying()) return;
    this.postUploadRecoveryInFlight = true;
    try {
      await this.refreshWifiLibrary();
      await this.refreshDeviceCapsules();
      await this.syncDeviceIntoDataService(status);
    } finally {
      this.postUploadRecoveryInFlight = false;
    }
  }

  private isUploadBusy(status: FirmwareStatus | null | undefined): boolean {
    const uploadState = status?.uploadState ?? 'idle';
    return ['preparing', 'receiving', 'verifying', 'finalizing'].includes(uploadState);
  }

  private describeRuntime(runtime: DeviceRuntimeStatus | null): string {
    if (this.wifiRecoveryActive()) {
      return 'WiFi control is reconnecting. The portal is holding the last known device state on screen until status polling recovers.';
    }

    if (!runtime) return '';

    if (runtime.uploadState === 'error') {
      return 'The last upload failed verification on-device. Wait for idle, then retry the transfer.';
    }

    if (runtime.uploadState !== 'idle' && runtime.uploadState !== 'complete') {
      return runtime.httpMode === 'minimal'
        ? 'Large upload in progress. Minimal status stays online while playback controls stay blocked.'
        : 'Large upload in progress. The device will return to full control mode when the transfer settles.';
    }

    if (runtime.bootState === 'booting') {
      return 'Device is still booting and validating SD, audio, WiFi, and HTTP readiness.';
    }

    if (runtime.mcu?.stackTight) {
      return 'Playback task stack headroom is getting tight. Let the device settle before heavier transfers or repeated refreshes.';
    }

    if (runtime.mcu?.lowMemory) {
      return 'MCU free heap is running low. Live UI can fall behind until memory recovers or the HTTP server resets.';
    }

    if (runtime.bootState === 'degraded') {
      switch (runtime.degradedReason) {
        case 'sd_unavailable':
          return 'SD storage is not mounted. Tracks, cover art, and booklet data will stay unavailable until storage recovers.';
        case 'audio_unverified':
          return 'Audio hardware did not verify cleanly at boot. Playback should be treated as unavailable until the device recovers.';
        case 'upload_failed':
          return 'The last upload did not finalize cleanly. Check the runtime state before retrying.';
        default:
          return 'Device is online but running in a degraded state.';
      }
    }

    return '';
  }
}
