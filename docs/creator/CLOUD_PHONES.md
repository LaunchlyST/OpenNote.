# Desknoty Creator — Cloud Phones: install, requirements and Windows test plan

Cloud Phones run real Android Emulator phones on **your own computer** through the
Desknoty Creator companion. Creator (in the browser) shows them live and controls
them. Nothing is simulated: every screen, app and file is on a real Android system.
Included with Pro; no extra subscription, no cloud phone fees, no limit on saved
phone profiles. How many run **at once** depends only on your computer.

## Hardware requirements

| | Minimum (1 phone) | Recommended (2–4 phones) | Large (6+ phones) |
|---|---|---|---|
| Windows | 10 (2004+) or 11, 64-bit | 11 | 11 |
| CPU | 4 threads with VT-x / AMD-V | 8+ threads | 16+ threads |
| Memory | 8 GB | 16 GB | 32–64 GB |
| Disk | 20 GB free (SSD) | 60 GB free SSD | 150 GB+ SSD |
| GPU | any (software fallback) | any DirectX 11 / Vulkan GPU | dedicated GPU |

Rule of thumb: each running phone uses **2 CPU threads and its RAM setting + ~0.8 GB**
(e.g. a 2 GB phone ≈ 2.8 GB). Computer Resources shows the real figures and how
many more fit. Each Android version needs ~1.5–2 GB of disk once; each phone 3–10 GB.

**Hardware virtualisation is required for usable speed.** Turn on Intel VT-x /
AMD-V (SVM) in the BIOS/UEFI and the Windows feature *Windows Hypervisor Platform*
(the installer offers to turn it on). Without it phones still run, but boot takes
5–15 minutes and apps are very slow.

## Install on Windows

1. Creator → **Connected Computers** → download `desknoty-companion.zip`, unzip it to a
   permanent folder (e.g. `Documents\desknoty-companion`).
2. Double-click `start-windows.bat`. The installer asks before each step:
   - checks Windows version, memory, disk, CPU virtualisation; offers to enable
     *Windows Hypervisor Platform* (admin prompt + restart);
   - installs Node.js LTS and Java 17 (Temurin) with winget if missing;
   - downloads Google's Android command-line tools, then ADB, the Android Emulator
     and **Android 14 with Google Play** (you accept the Android SDK License);
   - optionally installs FFmpeg (video editor);
   - installs the companion's packages, pairs with the code from Creator →
     Connected Computers → **Get pairing code**, adds Start-menu / sign-in shortcuts.
3. Leave the companion window open. It reconnects by itself after network loss or
   sleep (1 s → 30 s back-off).
4. More Android versions (9–16, with or without Google Play) can be downloaded later
   from Creator: Cloud Phones → New phone → *Download another Android version*.

## Using it
- **New phone** → *Create a new Android Emulator phone* → Android version, CPU,
  RAM, storage, screen size, how many. Start it from the list. If the computer
  is short of memory (or at your limit in Computer Resources) the phone is
  **queued** and starts by itself when there is room.
- **Pause** freezes a running phone in memory (no CPU); **Resume** continues
  instantly. **Stop** saves the phone (Quick Boot snapshot) and frees its memory.
  Switching project pauses/stops the previous project's phones and resumes this one's.
- Live screen: H.264 video, sound (Android 11+), mouse/touch, wheel scroll,
  keyboard (any language), clipboard both ways, screenshots, screen recording,
  full screen, APK install, file send. Device Wall shows 1/2/4/6/12/24/custom.
- **Internet problems** (Wi-Fi shows but nothing loads): phone page → *Internet* →
  **Fix DNS** sets fixed DNS servers (8.8.8.8, 1.1.1.1) that stay on every restart.
  Network Manager → *Test connection* checks DNS, a real HTTP request, the HTTPS
  port and Android's own internet validation.
- App Manager → *App compatibility check*: opens TikTok / Instagram / Pinterest /
  YouTube / Facebook / Chrome / Play Store on the phone and reports install,
  start, scroll, still-running, crash log and internet connection.

## Troubleshooting
| Symptom | Fix |
|---|---|
| "Hardware virtualisation is off" in Computer Resources | Enable VT-x/AMD-V in BIOS; Windows Features → *Windows Hypervisor Platform* → restart. |
| Phone stays "Queued" | Not enough free memory or your limit reached; stop/pause a phone or raise the limit. |
| No internet in Android | *Fix DNS*. If you use a VPN/antivirus with "HTTPS scanning", allow `qemu-system-x86_64.exe`. Check the PC clock. |
| HTTPS sites fail but HTTP works | Something on the PC re-signs HTTPS (antivirus, corporate proxy). Android rejects it — this is correct security behaviour. |
| No sound | Sound needs Android 11+; the PC needs a working audio output device; click *Sound on* in the phone view. |
| Phone screen black / "image stream" fallback | Update GPU driver; try graphics mode "swiftshader" for that phone. |
| Pairing fails | Codes work once for 10 minutes — get a new one. |
| Logs | `%USERPROFILE%\.desknoty-companion\logs\<phone>.log` and the companion window. |

## Third-party apps
Apps are installed from Google Play (Google Play images) or as APKs you upload.
Desknoty does not bypass any app's rules: no fingerprint spoofing, no root hiding,
no device-check evasion. Some apps detect emulators and limit features (see the
compatibility report). Follow each platform's terms.

## Windows test plan (run on your PC — cannot be run from the cloud)
Tick each and send the results (or screenshots) back:

1. **Install**: fresh unzip → `start-windows.bat` → every step completes; Start-menu
   shortcut exists; Computer Resources shows "Hardware virtualisation is on".
2. **Reconnect**: disconnect Wi-Fi 30 s → companion log shows "retrying" then
   "Connected"; Creator shows the computer online again without re-pairing.
3. **Android 14 + Play**: New phone → Android 14 Google Play → Start → boots in < 2 min.
4. **Internet**: Network Manager → Test connection: all 4 checks green. Open Chrome →
   https://desknoty.com loads. Restart the phone → test again (still green).
5. **Audio**: open YouTube (or Chrome → any video) → *Sound on* → you hear it; volume
   +/-; mute; restart the phone → sound still works.
6. **Play Store**: sign in with a Google account → install TikTok, Instagram,
   Pinterest, YouTube, Facebook → App compatibility check for each → note results.
7. **Controls**: scroll feeds with the wheel and drag; type in a search box; paste
   from the PC; copy from the phone; screenshot; 10-second recording; full screen.
8. **Files**: Media Library → *Send to phones* an image and a video → visible in the
   phone gallery; File Manager upload/download/rename/move/delete; upload that image
   inside Instagram/TikTok (drafts only — do not publish unless you want to).
9. **Persistence**: Stop the phone → Start → apps, sign-ins and files are still there.
10. **Multiple phones**: create 2 (then 4 if RAM ≥ 16 GB) phones → start all → Device Wall
    shows all live; Synchronizer: tap/type on all; set limit to 1 → extra phone queues.
11. **Backup/restore**: stop a phone → Back up → change something → Restore → change gone.
12. **Pause/resume**: Pause → CPU in Task Manager drops → Resume → continues instantly.
13. **Projects**: switch project → previous phones pause/stop; switch back → resume.

## What was verified in the cloud test environment (no Windows, no KVM)
See `docs/creator/PROGRESS.md` → Cloud Phones test log for exact results.
