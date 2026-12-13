
import { Component, effect, inject, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterOutlet, RouterLink, RouterLinkActive, Router } from '@angular/router';
import { PlayerService, PlayerTrack } from '../../services/player.service';
import { DeviceConnectionService } from '../../services/device-connection.service';
import { CartService } from '../../services/cart.service';
import { DeviceRuntimeBannerComponent } from '../../components/device-runtime-banner/device-runtime-banner.component';
import { DEFAULT_COVER_DATA_URL } from '../../default-cover';
import { isDurableArtworkUrl } from '../../services/device-content.utils';

@Component({
  selector: 'app-fan-layout',
  standalone: true,
  imports: [CommonModule, RouterOutlet, RouterLink, RouterLinkActive, DeviceRuntimeBannerComponent],
  templateUrl: './fan-layout.component.html',
  styles: [`
    .fan-player-bar { bottom: 4rem; }
    @media (min-width: 1024px) {
      .fan-player-bar { bottom: auto; }
    }
  `],
})
export class FanLayoutComponent {
  playerService = inject(PlayerService);
  connectionService = inject(DeviceConnectionService);
  cartService = inject(CartService);
  private router = inject(Router);
  defaultCover = DEFAULT_COVER_DATA_URL;
  headerRuntime = this.connectionService.deviceRuntime;

  albumThumb(artworkUrl?: string): string {
    const cached = this.connectionService.wifi.coverDataUrl();
    if (cached) return cached;
    if (isDurableArtworkUrl(artworkUrl) && !this.connectionService.wifi.isLiveDeviceArtUrl(artworkUrl)) return artworkUrl!;
    return this.defaultCover;
  }

  sidebarOpen = signal(false);
  moreOpen = signal(false);
  playlistOverlayVisible = signal(false);
  cartOverlayVisible = signal(false);
  playerMoreOpen = signal(false);

  constructor() {
    effect(() => {
      const http = this.connectionService.deviceHttpAvailable();
      const playing = this.connectionService.wifi.isDevicePlaying();
      if (!http || playing) return;
      void this.connectionService.wifi.cacheCoverDataUrl();
    });
  }

  // Battery percentage from device WiFi or BLE status (-1 = unknown)
  batteryPercent = computed(() => {
    const conn = this.connectionService.connectionStatus();
    if (conn === 'wifi') {
      const status = this.connectionService.wifi.lastStatus();
      return status?.battery?.percent ?? -1;
    }
    if (conn === 'bluetooth') {
      const status = this.connectionService.ble.lastStatus();
      return status?.battery?.percent ?? -1;
    }
    return -1;
  });

  connectionChipLabel = computed(() => {
    if (this.connectionService.connectionStatus() === 'disconnected') return 'Connect';
    if (this.connectionService.isSimulationMode()) return 'Sim';
    return this.connectionService.connectionTransportLabel();
  });

  mainPadBottom = computed(() => {
    const playing = !!this.playerService.currentTrack();
    // mobile bottom nav (~64) + optional player (~72)
    if (playing) return 'pb-36 lg:pb-24';
    return 'pb-20 lg:pb-0';
  });

  togglePlaylistOverlay() {
    this.playlistOverlayVisible.update(v => !v);
    this.playerMoreOpen.set(false);
  }

  toggleCartOverlay() {
    this.cartOverlayVisible.update(v => !v);
    this.moreOpen.set(false);
  }

  toggleMore() {
    this.moreOpen.update(v => !v);
  }

  togglePlayerMore() {
    this.playerMoreOpen.update(v => !v);
  }

  selectTrack(track: PlayerTrack) {
    this.playerService.play(track);
  }

  logout() {
    this.router.navigate(['/login']);
  }

  openConnectionOptions() {
    this.router.navigate(['/fan/auth']);
  }

  formatTime(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  onSeekBarClick(event: MouseEvent) {
    const el = event.currentTarget as HTMLElement | null;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((event.clientX - rect.left) / rect.width) * 100;
    void this.playerService.seekToPercent(pct);
  }

  onVolumeInput(event: Event) {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) void this.playerService.setVolume(value);
  }

  playerCoverUrl(coverUrl?: string | null): string {
    const cached = this.connectionService.wifi.coverDataUrl();
    if (cached) return cached;
    const safe = this.connectionService.wifi.playbackSafeCoverUrl(coverUrl);
    if (safe && !this.connectionService.wifi.isLiveDeviceArtUrl(safe)) return safe;
    return this.defaultCover;
  }

  handleAlbumArtworkError(event: Event, artworkUrl?: string) {
    const playing = this.connectionService.wifi.isDevicePlaying();
    const candidates = [
      ...(playing ? [] : this.connectionService.wifi.coverArtCandidateUrls()),
      ...(playing ? [] : [artworkUrl || '']),
      this.connectionService.wifi.playbackSafeCoverUrl(artworkUrl),
      this.defaultCover,
    ].filter(Boolean);
    this.advanceImageFallback(event, candidates);
  }

  handlePlayerArtworkError(event: Event, artworkUrl?: string) {
    const playing = this.connectionService.wifi.isDevicePlaying();
    this.advanceImageFallback(event, [
      ...(playing ? [] : this.connectionService.wifi.coverArtCandidateUrls()),
      this.connectionService.wifi.playbackSafeCoverUrl(artworkUrl),
      this.defaultCover,
    ].filter(Boolean));
  }

  private advanceImageFallback(event: Event, candidates: string[]) {
    const target = event.target;
    if (!(target instanceof HTMLImageElement)) return;
    const playing = this.connectionService.wifi.isDevicePlaying();
    const current = this.normalizeImageUrl(target.currentSrc || target.src);
    const next = candidates.find((candidate) => {
      if (this.normalizeImageUrl(candidate) === current) return false;
      // Never fall back onto live device art mid-play (SPI pops).
      if (playing && this.connectionService.wifi.isLiveDeviceArtUrl(candidate)) return false;
      return true;
    });
    if (next) {
      target.src = next;
    }
  }

  private normalizeImageUrl(url: string): string {
    if (!url) return '';
    if (url.startsWith('data:')) return url;
    try {
      const parsed = new URL(url, window.location.origin);
      if (parsed.pathname.endsWith('/api/art')) {
        return `${parsed.origin}${parsed.pathname}?path=${parsed.searchParams.get('path') ?? ''}`;
      }
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return url;
    }
  }
}
