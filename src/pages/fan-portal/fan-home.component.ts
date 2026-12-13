
import { Component, DestroyRef, effect, inject, computed } from '@angular/core';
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
  heroArt = computed(() => this.coverArt(this.nowPlaying()?.coverUrl));
  rowArt = computed(() => this.coverArt());
  private destroyRef = inject(DestroyRef);

  private lastAccentArtKey = '';

  /** Device file while idle. Saved studio art while playing, so the art endpoint stays closed. */
  private coverArt(preferred?: string): string {
    if (this.connectionService.deviceHttpAvailable() && !this.connectionService.wifi.isDevicePlaying()) {
      const live = this.connectionService.wifi.coverArtUrl('/art/cover.jpg');
      if (live) return live;
    }
    const stored = preferred || this.connectedAlbum()?.artworkUrl || '';
    if (isDurableArtworkUrl(stored) && !this.connectionService.wifi.isLiveDeviceArtUrl(stored)) return stored;
    return this.defaultCover;
  }

  constructor() {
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

  handleAlbumArtworkError(event: Event, artworkUrl?: string) {
    const playing = this.connectionService.wifi.isDevicePlaying();
    const candidates = [
      ...(playing ? [] : this.connectionService.wifi.coverArtCandidateUrls()),
      this.connectionService.wifi.playbackSafeCoverUrl(artworkUrl),
      this.defaultCover,
    ].filter(Boolean);
    this.advanceImageFallback(event, candidates);
  }

  private advanceImageFallback(event: Event, candidates: string[]) {
    const target = event.target;
    if (!(target instanceof HTMLImageElement)) return;
    const playing = this.connectionService.wifi.isDevicePlaying();
    const current = this.normalizeImageUrl(target.currentSrc || target.src);
    const next = candidates.find((candidate) => {
      if (this.normalizeImageUrl(candidate) === current) return false;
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
