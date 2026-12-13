import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DeviceConnectionService } from '../../services/device-connection.service';
import { DeviceWifiService } from '../../services/device-wifi.service';
import { DeviceBleService, BLE_CMD } from '../../services/device-ble.service';
import { PlayerService } from '../../services/player.service';
import { A2dpDevice, AudioWidthMode, EqPreset, PlaybackMode } from '../../types';
import { DEFAULT_COVER_DATA_URL } from '../../default-cover';

@Component({
  selector: 'app-fan-audio',
  standalone: true,
  imports: [CommonModule, RouterLink],
  styles: [`
    :host { display: block; }

    .audio-stage {
      position: relative;
      isolation: isolate;
      overflow: hidden;
      border-radius: 1.25rem;
      min-height: 22rem;
      background:
        radial-gradient(ellipse 80% 70% at 15% 10%, var(--album-accent-glow), transparent 55%),
        radial-gradient(ellipse 60% 50% at 90% 80%, rgba(0, 229, 255, 0.08), transparent 50%),
        var(--bg-raised);
      border: 1px solid var(--border-subtle);
    }

    .audio-stage::before {
      content: '';
      position: absolute;
      inset: 0;
      background:
        linear-gradient(180deg, transparent 40%, var(--bg-raised) 100%),
        repeating-linear-gradient(
          90deg,
          transparent 0,
          transparent 11.1%,
          rgba(255,255,255,0.025) 11.1%,
          rgba(255,255,255,0.025) 11.2%
        );
      pointer-events: none;
      z-index: 0;
    }

    .audio-stage > * { position: relative; z-index: 1; }

    .eq-svg {
      width: 100%;
      height: clamp(11rem, 28vw, 16rem);
      display: block;
    }

    .preset-row {
      display: flex;
      gap: 0.5rem;
      overflow-x: auto;
      padding-bottom: 0.25rem;
      scrollbar-width: thin;
    }

    .preset-chip {
      flex: 0 0 auto;
      padding: 0.65rem 1rem;
      border-radius: 999px;
      border: 1px solid var(--border-default);
      background: transparent;
      color: var(--fg-muted);
      font-size: 0.8125rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
      cursor: pointer;
      white-space: nowrap;
      position: relative;
      z-index: 2;
      pointer-events: auto;
      -webkit-tap-highlight-color: transparent;
    }

    .preset-chip:hover {
      color: var(--fg-strong);
      border-color: var(--border-strong);
    }

    .preset-chip.active {
      color: #0a0d14;
      background: var(--album-accent);
      border-color: transparent;
    }

    .vol-slider {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      height: 3px;
      border-radius: 999px;
      background: var(--bg-elev);
      outline: none;
    }

    .vol-slider::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: var(--album-accent);
      cursor: pointer;
      border: 2px solid var(--bg-raised);
      box-shadow: 0 0 0 1px var(--album-accent-glow);
    }

    .seg {
      display: inline-flex;
      border: 1px solid var(--border-default);
      border-radius: 999px;
      overflow: hidden;
    }

    .seg button {
      padding: 0.5rem 0.95rem;
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--fg-muted);
      background: transparent;
      border: 0;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }

    .seg button + button {
      border-left: 1px solid var(--border-default);
    }

    .seg button.active {
      background: var(--album-accent-soft);
      color: var(--album-accent);
    }

    .now-art {
      width: 4.5rem;
      height: 4.5rem;
      border-radius: 0.75rem;
      object-fit: cover;
      background: var(--bg-elev);
      box-shadow: 0 12px 40px rgba(0,0,0,0.35);
    }

    details.more summary {
      list-style: none;
      cursor: pointer;
      color: var(--fg-muted);
      font-size: 0.8125rem;
      font-weight: 600;
    }
    details.more summary::-webkit-details-marker { display: none; }
  `],
  template: `
    @if (connectionService.connectionStatus() === 'disconnected') {
      <div class="max-w-xl py-8">
        <div class="eyebrow">Audio</div>
        <h1 class="h-display-1 mt-3">Connect to shape sound</h1>
        <p class="mt-4 text-fg-muted leading-relaxed">
          EQ, level, and stereo width live on the DPA. Connect over WiFi first.
        </p>
        <a routerLink="/fan/auth" class="btn btn-accent btn-lg mt-8">Connect Device</a>
      </div>
    } @else {
      <div class="space-y-8 pb-6">
        <!-- One composition: now playing + EQ surface -->
        <section class="audio-stage p-5 sm:p-7 lg:p-8">
          <div class="flex items-end justify-between gap-4 mb-6">
            <div class="min-w-0 flex items-center gap-4">
              <img
                class="now-art shrink-0"
                [src]="nowPlayingArt()"
                alt=""
                (error)="onArtError($event)" />
              <div class="min-w-0">
                <div class="text-[11px] font-mono uppercase tracking-[0.2em]" style="color: var(--album-accent);">
                  @if (playerService.isPlaying()) { Playing on DPA }
                  @else if (playerService.currentTrack()) { Paused }
                  @else { Sound on device }
                </div>
                <h1 class="h-display-2 mt-1.5 truncate">
                  {{ playerService.currentTrack()?.title || currentPresetMeta().label }}
                </h1>
                <p class="mt-1 text-sm text-fg-muted truncate">
                  {{ playerService.currentTrack()?.artist || currentPresetMeta().tagline }}
                </p>
              </div>
            </div>
            <div class="hidden sm:block text-right shrink-0">
              <div class="text-[11px] font-mono uppercase tracking-widest text-fg-faint">Level</div>
              <div class="mt-1 text-3xl font-display tabular-nums text-fg-strong tracking-tight">{{ currentVolume() }}</div>
            </div>
          </div>

          <svg viewBox="0 0 1000 340" preserveAspectRatio="none" class="eq-svg" aria-hidden="true">
            <defs>
              <linearGradient id="fanEqStroke" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" [attr.stop-color]="'var(--album-accent)'" stop-opacity="0.55"></stop>
                <stop offset="50%" [attr.stop-color]="'var(--album-accent)'" stop-opacity="1"></stop>
                <stop offset="100%" stop-color="#7dd3fc" stop-opacity="0.85"></stop>
              </linearGradient>
              <linearGradient id="fanEqFill" x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" [attr.stop-color]="'var(--album-accent)'" stop-opacity="0.28"></stop>
                <stop offset="100%" [attr.stop-color]="'var(--album-accent)'" stop-opacity="0"></stop>
              </linearGradient>
            </defs>
            <path d="M0 170 H1000" stroke="rgba(255,255,255,0.08)" stroke-width="1"></path>
            <path [attr.d]="eqFillPath()" fill="url(#fanEqFill)"></path>
            <path [attr.d]="eqCurvePath()" stroke="url(#fanEqStroke)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" fill="none"></path>
            @for (node of eqNodes(); track node.label) {
              <g [attr.transform]="'translate(' + node.x + ' ' + node.y + ')'">
                <circle r="11" fill="var(--bg-raised)" stroke="rgba(255,255,255,0.16)" stroke-width="1"></circle>
                <circle r="4.5" fill="var(--album-accent)"></circle>
              </g>
            }
          </svg>

          <div class="mt-3 flex justify-between text-[10px] font-mono text-fg-faint tracking-wider">
            @for (label of frequencyLabels; track label) {
              <span>{{ label }}</span>
            }
          </div>
        </section>

        <!-- Level -->
        <section>
          <div class="flex items-baseline justify-between gap-3 mb-3">
            <h2 class="h-display-3">Level</h2>
            <span class="text-sm font-mono tabular-nums text-fg-muted">{{ currentVolume() }}%</span>
          </div>
          <div class="flex items-center gap-3">
            <button type="button" class="btn btn-ghost btn-sm" (click)="volumeDown()" aria-label="Quieter">−</button>
            <input
              class="vol-slider"
              type="range"
              min="0"
              max="100"
              [value]="currentVolume()"
              (input)="onVolumeInput($event)"
              aria-label="Output level" />
            <button type="button" class="btn btn-ghost btn-sm" (click)="volumeUp()" aria-label="Louder">+</button>
          </div>
        </section>

        <!-- EQ presets — one row, not a card grid -->
        <section>
          <div class="flex items-baseline justify-between gap-3 mb-3">
            <h2 class="h-display-3">EQ</h2>
            <span class="text-xs text-fg-faint">{{ currentPresetMeta().tagline }}</span>
          </div>
          <div class="preset-row">
            @for (preset of eqPresets; track preset.id) {
              <button
                type="button"
                class="preset-chip"
                [class.active]="currentEq() === preset.id"
                (click)="setEq(preset.id)">
                {{ preset.label }}
              </button>
            }
          </div>
        </section>

        <!-- Stereo + repeat — compact segments -->
        <section class="flex flex-wrap items-center gap-6">
          <div>
            <div class="text-[11px] font-mono uppercase tracking-widest text-fg-faint mb-2">Stereo</div>
            <div class="seg">
              @for (mode of widthModes; track mode.id) {
                <button type="button" [class.active]="currentWidth() === mode.id" (click)="setStereoWidth(mode.id)">
                  {{ mode.label }}
                </button>
              }
            </div>
          </div>
          <div>
            <div class="text-[11px] font-mono uppercase tracking-widest text-fg-faint mb-2">Play mode</div>
            <div class="seg">
              @for (mode of playbackModes; track mode.id) {
                <button type="button" [class.active]="currentMode() === mode.id" (click)="setMode(mode.id)">
                  {{ mode.label }}
                </button>
              }
            </div>
          </div>
        </section>

        <!-- Bluetooth tucked away -->
        <details class="more pt-2 border-t" style="border-color: var(--border-subtle);">
          <summary class="py-3">Bluetooth output</summary>
          <div class="pb-2 space-y-3">
            <p class="text-sm text-fg-muted">
              {{ a2dpStatusLabel() }}{{ a2dpDeviceName() ? ' · ' + a2dpDeviceName() : '' }}
            </p>
            <div class="flex flex-wrap gap-2">
              <button type="button" class="btn btn-soft btn-sm" (click)="scanA2dp()" [disabled]="scanning()">
                {{ scanning() ? 'Scanning…' : 'Scan' }}
              </button>
              <button type="button" class="btn btn-ghost btn-sm" (click)="disconnectA2dp()" [disabled]="!a2dpConnected()">
                Disconnect
              </button>
            </div>
            @if (discoveredDevices().length > 0) {
              <div class="space-y-1">
                @for (device of discoveredDevices(); track device.addr) {
                  <button
                    type="button"
                    class="w-full text-left px-3 py-2.5 rounded-lg text-sm text-fg-default hover:bg-white/[0.03] transition-colors"
                    style="border: 1px solid var(--border-subtle);"
                    (click)="connectA2dp(device.addr)"
                    [disabled]="connecting()">
                    <div class="font-medium">{{ device.name || 'Unnamed' }}</div>
                    <div class="text-[11px] font-mono text-fg-faint mt-0.5">{{ device.addr }} · {{ device.rssi }} dBm</div>
                  </button>
                }
              </div>
            }
          </div>
        </details>
      </div>
    }
  `,
})
export class FanAudioComponent {
  connectionService = inject(DeviceConnectionService);
  playerService = inject(PlayerService);
  private wifiService = inject(DeviceWifiService);
  private bleService = inject(DeviceBleService);
  private defaultCover = DEFAULT_COVER_DATA_URL;

  scanning = signal(false);
  connecting = signal(false);
  discoveredDevices = signal<A2dpDevice[]>([]);

  eqPresets = [
    { id: 'flat' as EqPreset, label: 'Flat', meta: 'Reference', tagline: 'Zero contour', bandSummary: { low: 'Flat', mid: 'Flat', high: 'Flat' } },
    { id: 'dpa_signature' as EqPreset, label: 'DPA', meta: 'House curve', tagline: 'Signature lift', bandSummary: { low: 'Warm', mid: 'Open', high: 'Gloss' } },
    { id: 'hip_hop' as EqPreset, label: 'Hip-Hop', meta: 'Low shelf', tagline: 'Bass weight', bandSummary: { low: 'Heavy', mid: 'Tight', high: 'Crisp' } },
    { id: 'pop' as EqPreset, label: 'Pop', meta: 'Presence', tagline: 'Forward mids', bandSummary: { low: 'Round', mid: 'Bright', high: 'Air' } },
    { id: 'vocal' as EqPreset, label: 'Vocal', meta: 'Center push', tagline: 'Speech focus', bandSummary: { low: 'Trimmed', mid: 'Present', high: 'Air' } },
  ];

  widthModes = [
    { id: 'off' as AudioWidthMode, label: 'Focused' },
    { id: 'enhanced' as AudioWidthMode, label: 'Wide' },
  ];

  playbackModes = [
    { id: 'normal' as PlaybackMode, label: 'Normal' },
    { id: 'repeat_one' as PlaybackMode, label: 'Repeat' },
  ];

  readonly frequencyLabels = ['32', '63', '125', '250', '500', '1K', '2K', '4K', '16K'];

  private audio = computed(() => this.connectionService.deviceAudio());

  currentVolume = computed(() => this.playerService.volume() || this.audio()?.volume || 75);
  currentEq = computed(() => this.audio()?.eq ?? 'flat');
  currentWidth = computed(() => this.audio()?.width ?? 'off');
  currentMode = computed(() => this.audio()?.mode ?? 'normal');
  a2dpConnected = computed(() => {
    const s = this.audio()?.a2dp;
    return s === 'connected' || s === 'playing';
  });
  a2dpDeviceName = computed(() => this.audio()?.a2dpDevice ?? '');
  a2dpStatusLabel = computed(() => {
    const s = this.audio()?.a2dp ?? 'disconnected';
    switch (s) {
      case 'connected': return 'Connected';
      case 'playing': return 'Streaming';
      case 'connecting': return 'Connecting';
      default: return 'Not connected';
    }
  });

  nowPlayingArt = computed(() =>
    this.wifiService.playbackSafeCoverUrl(this.playerService.currentTrack()?.coverUrl)
    || this.wifiService.playbackSafeCoverUrl(this.connectionService.connectedAlbum()?.artworkUrl)
    || this.wifiService.preferredCoverArtUrl()
    || this.defaultCover
  );

  currentPresetMeta = computed(
    () => this.eqPresets.find((preset) => preset.id === this.currentEq()) ?? this.eqPresets[0]
  );

  eqCurvePath = computed(() => {
    switch (this.currentEq()) {
      case 'dpa_signature':
        return 'M0 194 C70 180 140 140 224 148 C306 156 362 186 434 182 C514 176 580 144 654 130 C736 116 820 126 904 142 C948 150 980 154 1000 158';
      case 'hip_hop':
        return 'M0 212 C72 150 146 112 232 124 C314 136 370 178 452 188 C536 196 602 186 670 170 C756 150 840 140 922 148 C958 152 986 156 1000 160';
      case 'pop':
        return 'M0 186 C84 176 150 172 224 176 C304 182 358 178 432 162 C512 146 586 136 660 140 C748 146 826 132 908 126 C954 124 984 124 1000 128';
      case 'vocal':
        return 'M0 200 C78 198 150 194 232 192 C312 188 382 168 454 148 C524 130 592 130 664 138 C746 146 826 150 908 152 C954 154 984 156 1000 158';
      default:
        return 'M0 170 C110 170 220 170 332 170 C444 170 556 170 668 170 C780 170 890 170 1000 170';
    }
  });
  eqFillPath = computed(() => `${this.eqCurvePath()} L1000 340 L0 340 Z`);
  eqNodes = computed(() => {
    switch (this.currentEq()) {
      case 'hip_hop':
        return [{ x: 168, y: 126, label: 'LF' }, { x: 506, y: 190, label: 'LMF' }, { x: 842, y: 145, label: 'HF' }];
      case 'pop':
        return [{ x: 180, y: 176, label: 'LF' }, { x: 520, y: 146, label: 'MF' }, { x: 854, y: 128, label: 'HF' }];
      case 'vocal':
        return [{ x: 186, y: 191, label: 'LF' }, { x: 518, y: 132, label: 'MF' }, { x: 846, y: 150, label: 'HF' }];
      case 'dpa_signature':
        return [{ x: 170, y: 148, label: 'LF' }, { x: 518, y: 174, label: 'MF' }, { x: 846, y: 136, label: 'HF' }];
      default:
        return [{ x: 186, y: 170, label: 'LF' }, { x: 520, y: 170, label: 'MF' }, { x: 848, y: 170, label: 'HF' }];
    }
  });

  onArtError(event: Event) {
    const img = event.target;
    if (img instanceof HTMLImageElement && img.src !== this.defaultCover) {
      img.src = this.defaultCover;
    }
  }

  onVolumeInput(event: Event) {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) void this.playerService.setVolume(value);
  }

  async volumeUp() {
    await this.playerService.volumeUp();
  }

  async volumeDown() {
    await this.playerService.volumeDown();
  }

  async setEq(preset: EqPreset) {
    // Optimistic UI is applied inside wifiService.setEqPreset.
    if (this.connectionService.deviceHttpAvailable()) {
      await this.wifiService.setEqPreset(preset);
      return;
    }
    await this.bleService.sendCommand(BLE_CMD.CYCLE_EQ);
  }

  async setStereoWidth(mode: AudioWidthMode) {
    if (this.connectionService.deviceHttpAvailable()) {
      await this.wifiService.setStereoWidth(mode);
    }
  }

  async setMode(mode: PlaybackMode) {
    if (this.connectionService.deviceHttpAvailable()) {
      await this.wifiService.setPlaybackMode(mode);
      return;
    }
    await this.bleService.sendCommand(BLE_CMD.CYCLE_MODE);
  }

  async scanA2dp() {
    this.scanning.set(true);
    this.discoveredDevices.set([]);
    try {
      if (this.connectionService.deviceHttpAvailable()) {
        const devices = await this.wifiService.scanA2dpDevices();
        this.discoveredDevices.set(devices);
      } else {
        await this.bleService.sendCommand(BLE_CMD.A2DP_SCAN);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const devices = await this.wifiService.getA2dpDevices();
        this.discoveredDevices.set(devices);
      }
    } finally {
      this.scanning.set(false);
    }
  }

  async connectA2dp(addr: string) {
    this.connecting.set(true);
    try {
      await this.wifiService.connectA2dp(addr);
      await this.refreshStatusQuiet();
    } finally {
      this.connecting.set(false);
    }
  }

  async disconnectA2dp() {
    await this.wifiService.disconnectA2dp();
    await this.refreshStatusQuiet();
  }

  private async refreshStatusQuiet() {
    try {
      await this.wifiService.getStatus({ maxAgeMs: 0, forceRefresh: true, timeoutMs: 2500 });
    } catch {
      // ignore
    }
  }
}
