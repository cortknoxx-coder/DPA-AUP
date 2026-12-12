# Restore pre–UX Placement Pass device dashboard

This is the on-device dashboard design from commit `59f381d` (immediately before the Fan + Device UX Placement Pass).

## Restore + regenerate + flash

```bash
cd firmware/dpa-esp32
cp backups/pre-ux-placement-2026-12-12/dashboard.html ./dashboard.html
cp backups/pre-ux-placement-2026-12-12/dashboard.h ./dashboard.h
# or: bash ./gen_dashboard.sh   # after copying only dashboard.html
pio run -t upload
```

Then open the device AP dashboard at `http://192.168.4.1`.

## Keep the new design instead

No action needed — current `dashboard.html` / `dashboard.h` are the UX Placement Pass versions (also copied under `backups/ux-placement-pass-2026-12-12/`).
