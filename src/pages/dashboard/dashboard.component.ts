import { Component, inject, signal } from '@angular/core';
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

  /** Full cover for the card. The file on the connected DPA wins while idle.
   *  Saved studio art is the fallback, and playback never opens the art file. */
  coverFor(album: Album): string {
    if (!this.coverMiss()[album.albumId] && this.albumIsOnDevice(album)) {
      const live = this.connection.wifi.coverArtUrl('/art/cover.jpg');
      if (live) return live;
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

  private albumIsOnDevice(album: Album): boolean {
    if (!this.connection.deviceHttpAvailable() || this.connection.wifi.isDevicePlaying()) return false;
    const deviceTitle = (this.connection.wifi.lastStatus()?.album || '').trim();
    return !!deviceTitle && album.title.trim() === deviceTitle;
  }
}
