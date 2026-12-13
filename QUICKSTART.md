# DPA Quick Reference — Pull, Build, Flash, Run

## Linux Setup (Ubuntu / Debian — one-time)

### 1. Install system dependencies

```bash
sudo apt update
sudo apt install -y python3 python3-pip git usbutils
```

### 2. Install PlatformIO CLI

```bash
pip3 install --user platformio
# Add to PATH (add this line to ~/.bashrc or ~/.zshrc)
echo 'export PATH="$PATH:$HOME/.local/bin"' >> ~/.bashrc
source ~/.bashrc
```

### 3. Install Node.js (22 LTS recommended)

```bash
# Using NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

### 4. Clone the repo

```bash
cd ~/Documents
git clone https://github.com/cortknoxx-coder/DPA-AUP.git
cd DPA-AUP
```

### 5. Set up USB access for ESP32-S3

```bash
# Create udev rules so you can flash without sudo
sudo tee /etc/udev/rules.d/99-esp32.rules > /dev/null << 'EOF'
# ESP32-S3 native USB CDC/JTAG
SUBSYSTEM=="tty", ATTRS{idVendor}=="303a", ATTRS{idProduct}=="1001", MODE="0666", GROUP="dialout", SYMLINK+="esp32s3"
# ESP32-S3 bootloader/download mode
SUBSYSTEM=="tty", ATTRS{idVendor}=="303a", ATTRS{idProduct}=="1002", MODE="0666", GROUP="dialout"
# CP2102/CP2104 USB-UART
SUBSYSTEM=="tty", ATTRS{idVendor}=="10c4", ATTRS{idProduct}=="ea60", MODE="0666", GROUP="dialout"
# CH340/CH341 USB-UART
SUBSYSTEM=="tty", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="7523", MODE="0666", GROUP="dialout"
EOF

# Reload udev and add yourself to dialout group
sudo udevadm control --reload-rules
sudo udevadm trigger
sudo usermod -aG dialout $USER
```

> **Important:** Log out and back in (or reboot) after `usermod` for the group change to take effect.

### 6. Plug in the DPA (USB port 1) and verify

```bash
lsusb                           # Should show "Espressif" or "USB JTAG/serial"
ls /dev/ttyACM*                 # Should show /dev/ttyACM0 (or similar)
```

> The Waveshare ESP32-S3 Zero uses **native USB CDC** — it shows up as `/dev/ttyACM0`, not `/dev/ttyUSB0`.
> If nothing shows up: **hold BOOT → tap RST → release BOOT** to enter download mode, then check again.

---

## Daily Dev Session (macOS — full copy-paste)

### 1. Pull latest + start portal (one terminal)

This starts the website **and** the USB/WiFi helper together. Paste the whole block:

```bash
cd /Users/corts/Documents/GitHub/DPA-AUP
git fetch origin
git checkout cursor/cloud-agent-1797059289126-je283
git pull
npm install --legacy-peer-deps
npm run dev
```

Then:
1. Open the URL printed in the terminal (usually **http://localhost:3000**) in Chrome
2. Hard-refresh the page (`Cmd+Shift+R`)
3. Join the DPA WiFi on your Mac if you are not already on it
4. In the portal, tap **WiFi Direct**
5. In the browser console, confirm `Connected via direct (http://192.168.4.1)`

Playback must use that direct IP, the same path as the on-device page. The dev proxy (`/dpa-api`) adds a hop that pops the audio. The on-device dashboard at **http://192.168.4.1** is the clean reference if the portal ever sounds wrong.

Leave that terminal window open while you use the portal. Stop it later with `Ctrl+C`.

### 2. Build & flash firmware (only when updating device software)

Open a **new** terminal tab and paste:

```bash
cd /Users/corts/Documents/GitHub/DPA-AUP/firmware/dpa-esp32
pio run
ls /dev/cu.usbmodem*
pio run --target upload --upload-port /dev/cu.usbmodem101
pio device monitor -p /dev/cu.usbmodem101 -b 115200
```

> Replace `usbmodem101` with whatever `ls /dev/cu.usbmodem*` shows.
> If flash fails: **hold BOOT → tap RST → release BOOT**, then re-run upload.
> `Ctrl+C` to exit serial monitor.

---

## macOS Setup (one-time)

### Install PlatformIO

```bash
pip3 install --user platformio
echo 'export PATH="$PATH:$HOME/Library/Python/3.9/bin"' >> ~/.zshrc
source ~/.zshrc
```

### USB port

```bash
ls /dev/cu.usbmodem*                                  # Find port
pio run --target upload --upload-port /dev/cu.usbmodem101
pio device monitor -p /dev/cu.usbmodem101 -b 115200
```

> Replace `usbmodem101` with whatever `ls /dev/cu.usbmodem*` prints.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `pio: command not found` | Run `export PATH="$PATH:$HOME/.local/bin"` and add to `~/.bashrc` |
| No `/dev/ttyACM*` after plugging in | Hold BOOT → tap RST → release BOOT, then re-check |
| `Permission denied` on `/dev/ttyACM0` | Run `sudo usermod -aG dialout $USER` then log out/in |
| Flash fails with "no serial data" | Wrong port — run `ls /dev/ttyACM*` and use the correct one |
| `npm install` fails | Try `npm install --legacy-peer-deps` |
| Build too big for flash | Already fixed — custom partition at 31.5% usage |
| Pops/clicks in the portal, clean on `192.168.4.1` | Portal must connect **direct** to the device IP, not `/dpa-api`. Pull this branch, restart `npm run dev`, hard-refresh, reconnect. Console should say `Connected via direct`. Do not fetch cover art off SD at the moment play starts. |
| Studio tracks show 0 / DEGRADED after play | Power-cycle the DPA. Do not auto-remount SD from the portal during boot. Empty SD status must not wipe the album track list. |
