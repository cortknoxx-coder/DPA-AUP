
import { Component, DestroyRef, effect, inject, computed, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DeviceConnectionService } from '../../services/device-connection.service';
import { RouterLink, Router } from '@angular/router';
import { DataService } from '../../services/data.service';
import { PlayerService } from '../../services/player.service';
import { mergeCapsuleFeeds } from '../../services/device-content.utils';
import { DEFAULT_COVER_DATA_URL } from '../../default-cover';
import { isDurableArtworkUrl } from '../../services/device-content.utils';
import { applyAlbumAccent, resetAlbumAccent } from '../../design/tokens';

@Component({
  selector: 'app-fan-home',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './fan-home.component.html'
})
export class FanHomeComponent {
  connectionService = inject(DeviceConnectionService);
  playerService = inject(PlayerService);
  private dataService = inject(DataService);
  private router = inject(Router);
  defaultCover = DEFAULT_COVER_DATA_URL;
  allCapsules = this.dataService.getAllCapsules();
  library = computed(() => this.connectionService.fanLibrary());
  connectedAlbum = computed(() => this.connectionService.connectedAlbum());
  capsules = computed(() =>
    mergeCapsuleFeeds(this.allCapsules(), this.connectionService.deviceCapsules(), {
      albumId: this.connectedAlbum()?.id,
      albumTitle: this.connectedAlbum()?.title,
      artistName: this.connectedAlbum()?.artistName,
    })
  );
  latestCapsule = computed(() => this.capsules()?.[0]);
  nowPlaying = computed(() => this.playerService.currentTrack());
  private coverFailed = signal(false);
  heroArt = computed(() => this.visibleCover());
  rowArt = computed(() => this.visibleCover());
  private destroyRef = inject(DestroyRef);

  private lastAccentArtKey = '';

  /** Cached device cover, then a saved image. Never a live /api/art URL. */
  private visibleCover(): string {
    if (this.coverFailed()) return this.defaultCover;
    const cached = this.connectionService.wifi.coverDataUrl();
    if (cached) return cached;
    const stored = this.connectedAlbum()?.artworkUrl || '';
    if (isDurableArtworkUrl(stored) && !this.connectionService.wifi.isLiveDeviceArtUrl(stored)) return stored;
    return this.defaultCover;
  }

  constructor() {
    effect(() => {
      const http = this.connectionService.deviceHttpAvailable();
      const playing = this.connectionService.wifi.isDevicePlaying();
      if (!http || playing) return;
      void this.connectionService.wifi.cacheCoverDataUrl();
    });
    effect(() => {
      const art = this.heroArt();
      // Only re-tint when the art path changes — not on every cache-bust / status tick.
      const key = this.artPathKey(art);
      if (!key) {
        if (this.lastAccentArtKey) {
          this.lastAccentArtKey = '';
          resetAlbumAccent();
        }
        return;
      }
      if (key === this.lastAccentArtKey) return;
      this.lastAccentArtKey = key;
      void applyAlbumAccent(art);
    });
    this.destroyRef.onDestroy(() => resetAlbumAccent());
  }

  private artPathKey(url: string | undefined): string {
    if (!url) return '';
    if (url.startsWith('data:')) return 'data';
    try {
      const parsed = new URL(url, window.location.origin);
      return `${parsed.pathname}?path=${parsed.searchParams.get('path') ?? ''}`;
    } catch {
      return url.split('?')[0] || url;
    }
  }

  openConnectionOptions() {
    this.router.navigate(['/fan/auth']);
  }

  isActiveTrack(track: { id: string; blobId?: string; title?: string }): boolean {
    const cur = this.playerService.currentTrack();
    if (!cur) return false;
    return cur.id === track.id
      || (!!track.blobId && cur.blobId === track.blobId)
      || cur.title === track.title;
  }

  playLibraryTrack(track: { id: string; title: string; durationSec: number; blobId: string; trackNo: number }) {
    const album = this.connectedAlbum();
    const lib = this.library();
    if (lib?.tracks?.length) {
      this.playerService.queue.set(
        lib.tracks.map((t) => ({
          id: t.id,
          title: t.title,
          artist: album?.artistName || 'Artist',
          album: album?.title || 'Album',
          duration: t.durationSec,
          coverUrl: album?.artworkUrl || this.defaultCover,
          blobId: t.blobId || t.id,
        }))
      );
    }
    void this.playerService.play({
      id: track.id,
      title: track.title,
      artist: album?.artistName || 'Artist',
      album: album?.title || 'Album',
      duration: track.durationSec,
      coverUrl: album?.artworkUrl || this.defaultCover,
      blobId: track.blobId || track.id,
    });
  }

  /** Primary hero CTA — start first on-device track when possible, else open the album. */
  playConnectedAlbum() {
    const album = this.connectedAlbum();
    const lib = this.library();
    const first = lib?.tracks?.[0];
    if (first) {
      this.playLibraryTrack(first);
      return;
    }
    if (album?.id) {
      void this.router.navigate(['/fan/app/album', album.id]);
    }
  }

  formatTrackDuration(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  handleAlbumArtworkError(_event: Event, _artworkUrl?: string) {
    this.coverFailed.set(true);
  }
}
