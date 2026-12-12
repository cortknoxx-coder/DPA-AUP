import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { DeviceConnectionService } from '../../services/device-connection.service';
import { DeviceWifiService } from '../../services/device-wifi.service';
import { DeviceBleService, BLE_CMD } from '../../services/device-ble.service';
import { A2dpDevice, AudioWidthMode, EqPreset, PlaybackMode } from '../../types';

@Component({
  selector: 'app-fan-audio',
  standalone: true,
  imports: [CommonModule],
  styles: [`
    :host {
      display: block;
      min-height: 100%;
      background:
        radial-gradient(circle at top, rgba(93, 93, 93, 0.16), transparent 35%),
        linear-gradient(180deg, #090909 0%, #111213 38%, #090909 100%);
      color: #f5f5f4;
    }

    .console-shell {
      width: min(1260px, 100%);
      margin: 0 auto;
      padding: 18px 14px 38px;
    }

    .console-frame {
      border-radius: 28px;
      padding: 14px;
      background:
        linear-gradient(180deg, rgba(62, 64, 67, 0.96), rgba(26, 27, 29, 0.98)),
        linear-gradient(180deg, rgba(255, 255, 255, 0.08), transparent);
      border: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow:
        0 28px 80px rgba(0, 0, 0, 0.45),
        inset 0 1px 0 rgba(255, 255, 255, 0.08),
        inset 0 -1px 0 rgba(0, 0, 0, 0.6);
    }

    .console-surface {
      border-radius: 22px;
      padding: 14px;
      background:
        linear-gradient(180deg, rgba(42, 44, 47, 0.98), rgba(15, 16, 17, 0.99));
      border: 1px solid rgba(255, 255, 255, 0.06);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.03),
        inset 0 -1px 0 rgba(0, 0, 0, 0.45);
    }

    .console-label,
    .scribble-label,
    .module-title,
    .tiny-readout {
      font-family: "SFMono-Regular", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    .console-label {
      font-size: 10px;
      letter-spacing: 0.28em;
      text-transform: uppercase;
      color: rgba(245, 245, 244, 0.58);
      font-weight: 700;
    }

    .console-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 14px;
      margin-bottom: 14px;
    }

    .console-title {
      font-size: clamp(30px, 3.4vw, 46px);
      line-height: 0.92;
      letter-spacing: -0.05em;
      font-weight: 800;
      color: #fafaf9;
      margin: 10px 0 0;
    }

    .scribble-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      min-width: min(720px, 100%);
    }

    .scribble-strip {
      border-radius: 12px;
      padding: 10px 12px;
      background:
        linear-gradient(180deg, rgba(18, 18, 19, 0.98), rgba(8, 8, 9, 0.98));
      border: 1px solid rgba(255, 255, 255, 0.07);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }

    .scribble-label {
      font-size: 10px;
      letter-spacing: 0.22em;
      text-transform: uppercase;
      color: rgba(245, 245, 244, 0.44);
      font-weight: 700;
    }

    .scribble-value {
      margin-top: 5px;
      color: #fafaf9;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }

    .live-indicator {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 999px;
      background: rgba(0, 0, 0, 0.28);
      border: 1px solid rgba(255, 255, 255, 0.08);
    }

    .live-indicator .lamp {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #505050;
      box-shadow: 0 0 10px rgba(80, 80, 80, 0.45);
    }

    .live-indicator .lamp.live {
      background: #f59e0b;
      box-shadow: 0 0 18px rgba(245, 158, 11, 0.55);
    }

    .status-dock {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
      margin-top: 10px;
      padding: 8px;
      border-radius: 14px;
      background:
        linear-gradient(180deg, rgba(16, 17, 18, 0.9), rgba(7, 7, 8, 0.94));
      border: 1px solid rgba(255, 255, 255, 0.06);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.04),
        inset 0 -1px 0 rgba(0, 0, 0, 0.4);
    }

    .status-pill {
      min-width: 0;
      padding: 9px 10px;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.035);
      border: 1px solid rgba(255, 255, 255, 0.055);
    }

    .status-pill span {
      display: block;
      color: rgba(245, 245, 244, 0.42);
      font-size: 9px;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      font-weight: 800;
    }

    .status-pill strong {
      display: block;
      margin-top: 4px;
      color: #fafaf9;
      font-family: "SFMono-Regular", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .main-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.3fr) minmax(320px, 0.82fr);
      gap: 14px;
      align-items: start;
    }

    .eq-panel,
    .side-panel {
      border-radius: 18px;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.06);
      background:
        linear-gradient(180deg, rgba(30, 31, 33, 0.98), rgba(12, 12, 13, 0.99));
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.03),
        inset 0 -1px 0 rgba(0, 0, 0, 0.45);
    }

    .panel-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 12px;
      background: linear-gradient(180deg, rgba(54, 55, 58, 0.98), rgba(29, 30, 32, 0.98));
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }

    .topbar-left,
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .console-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-height: 32px;
      padding: 0 10px;
      border-radius: 10px;
      background: rgba(8, 8, 9, 0.58);
      border: 1px solid rgba(255, 255, 255, 0.06);
      color: rgba(250, 250, 249, 0.88);
      font-size: 11px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .console-badge svg {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
    }

    .eq-display {
      position: relative;
      padding: 14px 14px 12px;
      min-height: 520px;
      background:
        linear-gradient(180deg, rgba(12, 13, 14, 0.98), rgba(5, 5, 6, 1)),
        linear-gradient(90deg, rgba(255, 255, 255, 0.08) 1px, transparent 1px),
        linear-gradient(0deg, rgba(255, 255, 255, 0.08) 1px, transparent 1px);
      background-size: auto, 12.5% 100%, 100% 16.666%;
    }

    .db-rails {
      position: absolute;
      inset: 16px;
      display: flex;
      justify-content: space-between;
      pointer-events: none;
      color: rgba(245, 245, 244, 0.34);
      font-size: 10px;
      letter-spacing: 0.2em;
      text-transform: uppercase;
    }

    .db-column {
      display: grid;
      grid-template-rows: repeat(7, 1fr);
      align-items: stretch;
    }

    .db-column span {
      display: flex;
      align-items: center;
    }

    .db-column.right span {
      justify-content: flex-end;
    }

    .eq-svg {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 360px;
      display: block;
      margin-top: 26px;
    }

    .freq-strip {
      position: relative;
      z-index: 1;
      display: grid;
      grid-template-columns: repeat(9, minmax(0, 1fr));
      gap: 6px;
      margin-top: 6px;
      color: rgba(245, 245, 244, 0.5);
      font-size: 10px;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .eq-footer {
      position: relative;
      z-index: 1;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
      margin-top: 16px;
    }

    .status-cell {
      border-radius: 12px;
      padding: 10px 12px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.06);
    }

    .status-cell strong {
      display: block;
      margin-top: 4px;
      color: #fafaf9;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .module-stack {
      display: grid;
      gap: 12px;
      padding: 12px;
    }

    .module {
      border-radius: 16px;
      padding: 12px;
      background:
        linear-gradient(180deg, rgba(33, 34, 36, 0.98), rgba(12, 12, 13, 0.99));
      border: 1px solid rgba(255, 255, 255, 0.06);
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.03),
        inset 0 -1px 0 rgba(0, 0, 0, 0.45);
    }

    .module-title {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      color: rgba(245, 245, 244, 0.88);
      font-size: 11px;
      letter-spacing: 0.2em;
      text-transform: uppercase;
      font-weight: 800;
      margin-bottom: 12px;
    }

    .studio-group {
      display: grid;
      gap: 10px;
    }

    .studio-group-label {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      padding: 0 2px;
      font-family: "SFMono-Regular", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      letter-spacing: 0.24em;
      text-transform: uppercase;
      color: rgba(245, 245, 244, 0.42);
      font-weight: 700;
    }

    .studio-group-label strong {
      color: rgba(245, 245, 244, 0.72);
      font-weight: 800;
    }

    .studio-group.advanced {
      margin-top: 4px;
      padding-top: 12px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      opacity: 0.92;
    }

    .lamp-row {
      display: inline-flex;
      gap: 6px;
    }

    .lamp-row span {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.16);
    }

    .lamp-row span.live {
      background: #f59e0b;
      box-shadow: 0 0 10px rgba(245, 158, 11, 0.52);
    }

    .big-readout {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 10px;
    }

    .big-readout strong {
      font-family: "SFMono-Regular", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 44px;
      line-height: 1;
      letter-spacing: -0.08em;
      color: #fafaf9;
      font-weight: 800;
    }

    .big-readout span {
      color: rgba(245, 245, 244, 0.48);
      font-size: 10px;
      letter-spacing: 0.2em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .vu-track {
      position: relative;
      height: 16px;
      border-radius: 999px;
      overflow: hidden;
      background: rgba(0, 0, 0, 0.42);
      border: 1px solid rgba(255, 255, 255, 0.07);
      box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.5);
    }

    .vu-fill {
      position: absolute;
      inset: 0 auto 0 0;
      background: linear-gradient(90deg, #7c7c7c 0%, #f2f2f2 45%, #f59e0b 82%, #ef4444 100%);
      border-radius: inherit;
      box-shadow: 0 0 22px rgba(245, 158, 11, 0.28);
    }

    .trim-grid,
    .preset-grid,
    .mode-grid,
    .device-list {
      display: grid;
      gap: 10px;
    }

    .trim-grid {
      grid-template-columns: auto 1fr auto;
      align-items: center;
      gap: 12px;
    }

    .preset-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .mode-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .console-button {
      width: 100%;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.08);
      background:
        linear-gradient(180deg, rgba(56, 57, 60, 0.98), rgba(18, 18, 20, 0.98));
      color: #f8fafc;
      transition: transform 0.14s ease, border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    }

    .console-button:hover {
      transform: translateY(-1px);
      border-color: rgba(255, 255, 255, 0.18);
    }

    .console-button.active {
      border-color: rgba(245, 158, 11, 0.82);
      background:
        linear-gradient(180deg, rgba(96, 67, 18, 0.98), rgba(33, 22, 7, 0.98));
      box-shadow:
        inset 0 1px 0 rgba(255, 243, 205, 0.08),
        0 0 0 1px rgba(245, 158, 11, 0.1);
    }

    .console-button.pad {
      padding: 12px;
      text-align: left;
    }

    .console-button.tight {
      min-width: 0;
      height: 54px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0 14px;
    }

    .console-button svg {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }

    .button-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      color: #fafaf9;
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .button-meta {
      margin-top: 6px;
      color: rgba(245, 245, 244, 0.44);
      font-size: 10px;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .trim-button {
      width: 52px;
      height: 52px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .trim-button svg {
      width: 18px;
      height: 18px;
    }

    .tiny-readout {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding-top: 10px;
      margin-top: 10px;
      border-top: 1px solid rgba(255, 255, 255, 0.06);
      color: rgba(245, 245, 244, 0.5);
      font-size: 10px;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .tiny-readout strong {
      color: #fafaf9;
      font-size: 12px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .device-list {
      margin-top: 10px;
    }

    .device-list .console-button {
      text-align: left;
      padding: 12px;
    }

    .device-address {
      margin-top: 5px;
      color: rgba(245, 245, 244, 0.44);
      font-size: 10px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      font-weight: 700;
    }

    .disconnected {
      padding: 44px 20px;
      text-align: center;
    }

    .disconnected svg {
      width: 42px;
      height: 42px;
      margin: 0 auto 16px;
      color: rgba(245, 245, 244, 0.62);
    }

    @media (max-width: 1040px) {
      .main-grid {
        grid-template-columns: 1fr;
      }

      .scribble-grid {
        min-width: 0;
        width: 100%;
      }
    }

    @media (max-width: 720px) {
      .console-shell {
        padding-inline: 10px;
      }

      .scribble-grid,
      .eq-footer,
      .preset-grid,
      .mode-grid,
      .status-dock {
        grid-template-columns: 1fr;
      }

      .eq-display {
        min-height: 430px;
      }

      .eq-svg {
        height: 280px;
      }

      .freq-strip {
        grid-template-columns: repeat(3, minmax(0, 1fr));
      }
    }
  `],
  template: `
    <div class="console-shell">
      @if (connectionService.connectionStatus() === 'disconnected') {
        <div class="console-frame disconnected">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M12 2v8"></path>
            <path d="M7.5 5.5a7.5 7.5 0 1 0 9 0"></path>
          </svg>
          <div class="console-label">SSL-Style DSP Console</div>
          <div class="console-title">Connect Your DPA</div>
          <p class="mt-4 text-sm text-stone-400">Join over WiFi or Bluetooth to open the live EQ desk.</p>
        </div>
      } @else {
        <div class="console-frame">
          <div class="console-surface">
            <div class="console-header">
              <div>
                <div class="console-label">Fan Portal / Audio</div>
                <h1 class="console-title">Device EQ Desk</h1>
              </div>

              <div class="scribble-grid">
                <div class="scribble-strip">
                  <div class="scribble-label">Profile</div>
                  <div class="scribble-value">{{ currentPresetMeta().label }}</div>
                </div>
                <div class="scribble-strip">
                  <div class="scribble-label">Stereo</div>
                  <div class="scribble-value">{{ currentWidth() === 'enhanced' ? 'Enhanced' : 'Focused' }}</div>
                </div>
                <div class="scribble-strip">
                  <div class="scribble-label">Mode</div>
                  <div class="scribble-value">{{ currentMode() === 'repeat_one' ? 'Repeat One' : 'Normal' }}</div>
                </div>
                <div class="scribble-strip">
                  <div class="scribble-label">Control</div>
                  <div class="scribble-value">{{ audio()?.hasLiveStatus ? 'Live' : 'Cached' }}</div>
                </div>
              </div>
            </div>

            <div class="status-dock" aria-label="Device status">
              <div class="status-pill">
                <span>State</span>
                <strong>{{ audio()?.hasLiveStatus ? 'Live Device' : 'Cached' }}</strong>
              </div>
              <div class="status-pill">
                <span>Battery</span>
                <strong>{{ batteryLabel() }}</strong>
              </div>
              <div class="status-pill">
                <span>Storage</span>
                <strong>{{ storageInfo()?.usedMB ?? 0 }}/{{ storageInfo()?.totalMB ?? 0 }} MB</strong>
              </div>
              <div class="status-pill">
                <span>Library</span>
                <strong>{{ storageInfo()?.trackCount ?? 0 }} DPA / {{ storageInfo()?.capsuleCount ?? 0 }} Capsules</strong>
              </div>
            </div>

            <div class="main-grid mt-4">
              <section class="eq-panel">
                <div class="panel-topbar">
                  <div class="topbar-left">
                    <div class="console-badge">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
                        <path d="M4 19V5"></path>
                        <path d="M10 19V8"></path>
                        <path d="M16 19V11"></path>
                        <path d="M22 19V4"></path>
                      </svg>
                      <span>EQ Graph</span>
                    </div>
                    <div class="console-badge">
                      <span>{{ currentPresetMeta().tagline }}</span>
                    </div>
                  </div>
                  <div class="topbar-right">
                    <div class="console-badge">DPA1 Output</div>
                    <div class="console-badge">{{ currentVolume() }}%</div>
                  </div>
                </div>

                <div class="eq-display">
                  <div class="db-rails">
                    <div class="db-column">
                      <span>+12</span>
                      <span>+8</span>
                      <span>+4</span>
                      <span>0</span>
                      <span>-4</span>
                      <span>-8</span>
                      <span>-12</span>
                    </div>
                    <div class="db-column right">
                      <span>+12</span>
                      <span>+8</span>
                      <span>+4</span>
                      <span>0</span>
                      <span>-4</span>
                      <span>-8</span>
                      <span>-12</span>
                    </div>
                  </div>

                  <svg viewBox="0 0 1000 340" preserveAspectRatio="none" class="eq-svg">
                    <defs>
                      <linearGradient id="sslCurve" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stop-color="#f8fafc" stop-opacity="0.82"></stop>
                        <stop offset="65%" stop-color="#f59e0b" stop-opacity="0.96"></stop>
                        <stop offset="100%" stop-color="#f97316" stop-opacity="0.92"></stop>
                      </linearGradient>
                      <linearGradient id="sslFill" x1="0%" y1="0%" x2="0%" y2="100%">
                        <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.22"></stop>
                        <stop offset="100%" stop-color="#f59e0b" stop-opacity="0"></stop>
                      </linearGradient>
                    </defs>

                    <path d="M0 170 H1000" stroke="rgba(255,255,255,0.18)" stroke-width="1.2"></path>
                    <path [attr.d]="eqFillPath()" fill="url(#sslFill)"></path>
                    <path [attr.d]="eqCurvePath()" stroke="url(#sslCurve)" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round" fill="none"></path>
                    <path [attr.d]="eqCurvePath()" stroke="rgba(255,255,255,0.34)" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" fill="none"></path>

                    @for (node of eqNodes(); track node.label) {
                      <g [attr.transform]="'translate(' + node.x + ' ' + node.y + ')'">
                        <circle r="15" fill="#0d0d0e" stroke="rgba(255,255,255,0.18)" stroke-width="1.2"></circle>
                        <circle r="6.5" fill="#f59e0b"></circle>
                        <text y="34" text-anchor="middle" fill="rgba(245,245,244,0.68)" style="font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase;">
                          {{ node.label }}
                        </text>
                      </g>
                    }
                  </svg>

                  <div class="freq-strip">
                    @for (label of frequencyLabels; track label) {
                      <span>{{ label }}</span>
                    }
                  </div>

                  <div class="eq-footer">
                    <div class="status-cell">
                      <div class="console-label">Low Band</div>
                      <strong>{{ currentPresetMeta().bandSummary.low }}</strong>
                    </div>
                    <div class="status-cell">
                      <div class="console-label">Mid Band</div>
                      <strong>{{ currentPresetMeta().bandSummary.mid }}</strong>
                    </div>
                    <div class="status-cell">
                      <div class="console-label">High Band</div>
                      <strong>{{ currentPresetMeta().bandSummary.high }}</strong>
                    </div>
                    <div class="status-cell">
                      <div class="console-label">Image</div>
                      <strong>{{ currentWidth() === 'enhanced' ? 'Wide' : 'Focused' }}</strong>
                    </div>
                  </div>
                </div>
              </section>

              <section class="side-panel">
                <div class="module-stack">
                  <!-- Primary studio: volume + EQ + width -->
                  <div class="studio-group">
                    <div class="studio-group-label"><strong>Studio</strong><span>Primary</span></div>

                    <div class="module">
                      <div class="module-title">
                        <span>Master Trim</span>
                        <div class="lamp-row">
                          <span></span>
                          <span class="live"></span>
                          <span></span>
                        </div>
                      </div>

                      <div class="big-readout">
                        <strong>{{ currentVolume() }}</strong>
                        <span>Output</span>
                      </div>

                      <div class="vu-track">
                        <div class="vu-fill" [style.width.%]="currentVolume()"></div>
                      </div>

                      <div class="trim-grid mt-3">
                        <button class="console-button tight trim-button" (click)="volumeDown()" aria-label="Lower output">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
                            <path d="M6 12h12"></path>
                          </svg>
                        </button>
                        <div class="tiny-readout">
                          <span>Limiter</span>
                          <strong>{{ currentVolume() > 90 ? 'Near ceiling' : 'Headroom' }}</strong>
                        </div>
                        <button class="console-button tight trim-button" (click)="volumeUp()" aria-label="Raise output">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
                            <path d="M12 6v12"></path>
                            <path d="M6 12h12"></path>
                          </svg>
                        </button>
                      </div>
                    </div>

                    <div class="module">
                      <div class="module-title">
                        <span>EQ Profiles</span>
                        <div class="lamp-row">
                          <span class="live"></span>
                          <span></span>
                          <span></span>
                        </div>
                      </div>

                      <div class="preset-grid">
                        @for (preset of eqPresets; track preset.id) {
                          <button
                            class="console-button pad"
                            [class.active]="currentEq() === preset.id"
                            (click)="setEq(preset.id)">
                            <div class="button-head">
                              <span>{{ preset.label }}</span>
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                                <path [attr.d]="preset.iconPath"></path>
                              </svg>
                            </div>
                            <div class="button-meta">{{ preset.meta }}</div>
                          </button>
                        }
                      </div>
                    </div>

                    <div class="module">
                      <div class="module-title">
                        <span>Stereo Width</span>
                        <div class="lamp-row">
                          <span [class.live]="currentWidth() === 'off'"></span>
                          <span [class.live]="currentWidth() === 'enhanced'"></span>
                          <span></span>
                        </div>
                      </div>

                      <div class="mode-grid">
                        @for (mode of widthModes; track mode.id) {
                          <button
                            class="console-button pad"
                            [class.active]="currentWidth() === mode.id"
                            (click)="setStereoWidth(mode.id)">
                            <div class="button-head">
                              <span>{{ mode.label }}</span>
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                                <path [attr.d]="mode.iconPath"></path>
                              </svg>
                            </div>
                            <div class="button-meta">{{ mode.meta }}</div>
                          </button>
                        }
                      </div>
                    </div>
                  </div>

                  <!-- Advanced: transport + A2DP (same controls, demoted chrome) -->
                  <div class="studio-group advanced">
                    <div class="studio-group-label"><strong>Advanced</strong><span>Transport · Route</span></div>

                    <div class="module">
                      <div class="module-title">
                        <span>Transport</span>
                        <div class="lamp-row">
                          <span [class.live]="currentMode() === 'normal'"></span>
                          <span [class.live]="currentMode() === 'repeat_one'"></span>
                          <span></span>
                        </div>
                      </div>

                      <div class="mode-grid">
                        @for (mode of playbackModes; track mode.id) {
                          <button
                            class="console-button pad"
                            [class.active]="currentMode() === mode.id"
                            (click)="setMode(mode.id)">
                            <div class="button-head">
                              <span>{{ mode.label }}</span>
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                                <path [attr.d]="mode.iconPath"></path>
                              </svg>
                            </div>
                            <div class="button-meta">{{ mode.meta }}</div>
                          </button>
                        }
                      </div>
                    </div>

                    <div class="module">
                    <div class="module-title">
                      <span>Bluetooth Route</span>
                      <div class="lamp-row">
                        <span [class.live]="a2dpConnected()"></span>
                        <span></span>
                        <span></span>
                      </div>
                    </div>

                    <div class="tiny-readout">
                      <span>Status</span>
                      <strong>{{ a2dpStatusLabel() }}</strong>
                    </div>
                    <div class="tiny-readout">
                      <span>Device</span>
                      <strong>{{ a2dpDeviceName() || 'No route' }}</strong>
                    </div>

                    <div class="mode-grid mt-3">
                      <button class="console-button pad" (click)="scanA2dp()" [disabled]="scanning()">
                        <div class="button-head">
                          <span>{{ scanning() ? 'Scanning' : 'Scan Devices' }}</span>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                            <path d="M4 12a8 8 0 0 1 13.66-5.66L20 8.68V4h-4.68l2.35 2.35A9.5 9.5 0 1 0 21.5 12"></path>
                          </svg>
                        </div>
                        <div class="button-meta">Wireless output</div>
                      </button>

                      <button
                        class="console-button pad"
                        (click)="disconnectA2dp()"
                        [disabled]="!a2dpConnected()">
                        <div class="button-head">
                          <span>Disconnect</span>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                            <path d="M8 8l8 8"></path>
                            <path d="M16 8l-8 8"></path>
                          </svg>
                        </div>
                        <div class="button-meta">Release route</div>
                      </button>
                    </div>

                    @if (discoveredDevices().length > 0) {
                      <div class="device-list">
                        @for (device of discoveredDevices(); track device.addr) {
                          <button class="console-button" (click)="connectA2dp(device.addr)" [disabled]="connecting()">
                            <div class="button-head">
                              <span>{{ device.name || 'Unnamed Device' }}</span>
                              <span>{{ device.rssi }} dBm</span>
                            </div>
                            <div class="device-address">{{ device.addr }}</div>
                          </button>
                        }
                      </div>
                    }
                  </div>
                  </div>

                </div>
              </section>
            </div>
          </div>
        </div>
      }
    </div>
  `,
})
export class FanAudioComponent {
  connectionService = inject(DeviceConnectionService);
  private wifiService = inject(DeviceWifiService);
  private bleService = inject(DeviceBleService);

  scanning = signal(false);
  connecting = signal(false);
  discoveredDevices = signal<A2dpDevice[]>([]);

  eqPresets = [
    {
      id: 'flat' as EqPreset,
      label: 'Flat',
      meta: 'Reference',
      iconPath: 'M4 12h16',
      bandSummary: { low: 'Neutral', mid: 'Linear', high: 'Open' },
      tagline: 'Zero contour',
    },
    {
      id: 'dpa_signature' as EqPreset,
      label: 'DPA',
      meta: 'House curve',
      iconPath: 'M4 14c3-3 5-4 8-4s5 1 8 4',
      bandSummary: { low: 'Lifted', mid: 'Clean', high: 'Polished' },
      tagline: 'Premium contour',
    },
    {
      id: 'hip_hop' as EqPreset,
      label: 'Hip-Hop',
      meta: 'Low shelf',
      iconPath: 'M4 16c2-5 5-7 8-7 4 0 6 2 8 7',
      bandSummary: { low: 'Heavy', mid: 'Scooped', high: 'Smooth' },
      tagline: 'Bass forward',
    },
    {
      id: 'pop' as EqPreset,
      label: 'Pop',
      meta: 'Presence',
      iconPath: 'M4 14c2-1 4-2 6-2 4 0 6 2 10 2',
      bandSummary: { low: 'Tight', mid: 'Forward', high: 'Bright' },
      tagline: 'Modern sheen',
    },
    {
      id: 'vocal' as EqPreset,
      label: 'Vocal',
      meta: 'Center push',
      iconPath: 'M4 12c4 0 6-4 8-4s4 4 8 4',
      bandSummary: { low: 'Trimmed', mid: 'Present', high: 'Air' },
      tagline: 'Speech focus',
    },
  ];

  widthModes = [
    {
      id: 'off' as AudioWidthMode,
      label: 'Focused',
      meta: 'Center image',
      iconPath: 'M8 8v8M16 8v8',
    },
    {
      id: 'enhanced' as AudioWidthMode,
      label: 'Enhanced',
      meta: 'Wider image',
      iconPath: 'M5 12h14M8 8l-4 4 4 4M16 8l4 4-4 4',
    },
  ];

  playbackModes = [
    {
      id: 'normal' as PlaybackMode,
      label: 'Normal',
      meta: 'Linear queue',
      iconPath: 'M7 6v12l10-6-10-6Z',
    },
    {
      id: 'repeat_one' as PlaybackMode,
      label: 'Repeat One',
      meta: 'Loop current',
      iconPath: 'M7 7h8l-2-2m2 12H9l2 2M17 8v8',
    },
  ];

  readonly frequencyLabels = ['32', '63', '125', '250', '500', '1K', '2K', '4K', '16K'];

  private audio = computed(() => this.connectionService.deviceAudio());

  currentVolume = computed(() => this.audio()?.volume ?? 75);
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
      default: return 'Not Connected';
    }
  });

  batteryInfo = computed(() => this.connectionService.deviceBattery());
  storageInfo = computed(() => this.connectionService.deviceStorage());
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
        return [
          { x: 168, y: 126, label: 'LF' },
          { x: 506, y: 190, label: 'LMF' },
          { x: 842, y: 145, label: 'HF' },
        ];
      case 'pop':
        return [
          { x: 180, y: 176, label: 'LF' },
          { x: 520, y: 146, label: 'MF' },
          { x: 854, y: 128, label: 'HF' },
        ];
      case 'vocal':
        return [
          { x: 186, y: 191, label: 'LF' },
          { x: 518, y: 132, label: 'MF' },
          { x: 846, y: 150, label: 'HF' },
        ];
      case 'dpa_signature':
        return [
          { x: 170, y: 148, label: 'LF' },
          { x: 518, y: 174, label: 'MF' },
          { x: 846, y: 136, label: 'HF' },
        ];
      default:
        return [
          { x: 186, y: 170, label: 'LF' },
          { x: 520, y: 170, label: 'MF' },
          { x: 848, y: 170, label: 'HF' },
        ];
    }
  });

  batteryLabel(): string {
    const battery = this.batteryInfo();
    if (!battery) return 'Unavailable';
    if (battery.present === false) return 'USB Powered';
    const suffix = battery.charging ? ' / Charging' : '';
    return `${Math.max(0, battery.percent)}% / ${battery.voltage.toFixed(2)}V${suffix}`;
  }

  async volumeUp() {
    const newVol = Math.min(100, this.currentVolume() + 5);
    if (this.connectionService.connectionStatus() === 'wifi') {
      await this.wifiService.setVolume(newVol);
    } else {
      await this.bleService.sendCommand(BLE_CMD.VOLUME_UP);
    }
    await this.refreshStatus();
  }

  async volumeDown() {
    const newVol = Math.max(0, this.currentVolume() - 5);
    if (this.connectionService.connectionStatus() === 'wifi') {
      await this.wifiService.setVolume(newVol);
    } else {
      await this.bleService.sendCommand(BLE_CMD.VOLUME_DOWN);
    }
    await this.refreshStatus();
  }

  async setEq(preset: EqPreset) {
    if (this.connectionService.connectionStatus() === 'wifi') {
      await this.wifiService.setEqPreset(preset);
    } else {
      await this.bleService.sendCommand(BLE_CMD.CYCLE_EQ);
    }
    await this.refreshStatus();
  }

  async setStereoWidth(mode: AudioWidthMode) {
    if (this.connectionService.connectionStatus() === 'wifi') {
      await this.wifiService.setStereoWidth(mode);
      await this.refreshStatus();
    }
  }

  async setMode(mode: PlaybackMode) {
    if (this.connectionService.connectionStatus() === 'wifi') {
      await this.wifiService.setPlaybackMode(mode);
    } else {
      await this.bleService.sendCommand(BLE_CMD.CYCLE_MODE);
    }
    await this.refreshStatus();
  }

  async scanA2dp() {
    this.scanning.set(true);
    this.discoveredDevices.set([]);
    try {
      if (this.connectionService.connectionStatus() === 'wifi') {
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
      await this.refreshStatus();
    } finally {
      this.connecting.set(false);
    }
  }

  async disconnectA2dp() {
    await this.wifiService.disconnectA2dp();
    await this.refreshStatus();
  }

  private async refreshStatus() {
    try {
      await this.wifiService.getStatus();
    } catch {
      // ignore
    }
  }
}
