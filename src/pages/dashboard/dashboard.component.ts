import { Component, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { DataService } from '../../services/data.service';
import { DeviceConnectionService } from '../../services/device-connection.service';
import { isDurableArtworkUrl } from '../../services/device-content.utils';
import { DEFAULT_COVER_DATA_URL } from '../../default-cover';
import { Album } from '../../types';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './dashboard.component.html'
})
export class DashboardComponent {
  private dataService = inject(DataService);
  private connection = inject(DeviceConnectionService);
  albums = this.dataService.albums;
  defaultCover = DEFAULT_COVER_DATA_URL;
  private coverMiss = signal<Record<string, true>>({});

  constructor() {
    effect(() => {
      const http = this.connection.deviceHttpAvailable();
      const playing = this.connection.wifi.isDevicePlaying();
      if (!http || playing) return;
      void this.connection.wifi.cacheCoverDataUrl();
    });
  }

  /** Full cover. The cached device file while this album is on the DPA.
   *  Never a live /api/art URL, so the card cannot sit on a broken image. */
  coverFor(album: Album): string {
    if (!this.coverMiss()[album.albumId] && this.albumMatchesDevice(album)) {
      const cached = this.connection.wifi.coverDataUrl();
      if (cached) return cached;
    }
    return this.savedCover(album);
  }

  onCoverError(albumId: string): void {
    this.coverMiss.update((miss) => (miss[albumId] ? miss : { ...miss, [albumId]: true }));
  }

  private savedCover(album: Album): string {
    const url = album.artworkUrl || '';
    if (!isDurableArtworkUrl(url) || this.connection.wifi.isLiveDeviceArtUrl(url)) return this.defaultCover;
    return url;
  }

  private albumMatchesDevice(album: Album): boolean {
    if (!this.connection.deviceHttpAvailable()) return false;
    const deviceTitle = (this.connection.wifi.lastStatus()?.album || '').trim();
    return !!deviceTitle && album.title.trim() === deviceTitle;
  }
}
