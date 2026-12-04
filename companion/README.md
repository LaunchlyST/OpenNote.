# Desknoty Creator companion

Runs Android phones on your own computer and shows them live in your
Desknoty Creator dashboard. Your phones run on your hardware, so there is no
cloud phone fee and no limit on how many profiles you save.

## Needs
- Windows 10 (2004+) or 11, 64-bit (macOS and Linux also work)
- Hardware virtualisation: VT-x/AMD-V in the BIOS and "Windows Hypervisor Platform".
- 8 GB memory for one phone; each running phone uses its RAM setting + ~0.8 GB.
- The installer sets up everything else (Node.js, Java 17, Android command-line
  tools, ADB, the Android Emulator and Android 14 with Google Play), asking first.
- Full requirements, troubleshooting and the Windows test plan:
  docs/creator/CLOUD_PHONES.md in the Desknoty repository (also in Creator → Help Centre).

## Set up on Windows (quickest)
1. Unzip this folder somewhere permanent (for example `Documents\desknoty-companion`).
2. Double-click `start-windows.bat`. The first time, it runs `install-windows.ps1`,
   which checks your PC (Windows version, memory, disk, virtualisation), asks before
   it installs anything (Node.js, Java, Google's Android tools, an Android version,
   optional FFmpeg), pairs this PC with the code from Creator → Connected Computers →
   **Get pairing code**, and adds a Start menu shortcut (and, if you want, starts with Windows).
3. After that, double-clicking `start-windows.bat` just starts the companion.
   It reconnects by itself if the connection drops.

## Set up by hand (any system)
1. Unzip this folder and open a terminal in it.
2. `npm install`
3. In Desknoty: Creator → Connected Computers → **Get pairing code**.
4. `node companion.mjs pair YOURCODE --server https://desknoty.com --name "My PC"`
5. `node companion.mjs run` (on Windows you can double-click `start-windows.bat`).

Leave it running while you use Creator. It only makes an outgoing, encrypted
connection to Desknoty and opens no ports on your computer.

## What it does
- Fast live screen: H.264 video from the phone (via the bundled scrcpy-server,
  Apache-2.0, see THIRD_PARTY.md), decoded in your browser. Touch, scroll, typing
  (any language) and clipboard go straight to the phone. Sound on Android 11+.
  If a phone cannot do this, Creator falls back to a slower picture stream.
- App, File and Network managers, the Synchronizer and ADB tools in Creator run
  their commands on your phones through this companion.
- Phone backups are saved in `~/.desknoty-companion/backups` (empty disk space is
  not copied, so a backup is about the size of the data actually on the phone).
- Phones start only when the computer has memory for them; others wait in a queue
  and start by themselves (limits in Creator → Computer Resources).
- More Android versions (9–16) download from Creator → New phone.
- Per-phone settings (fixed DNS servers, graphics mode) live in
  `~/.desknoty-companion/profiles` and apply on every start.
- Without hardware virtualisation, emulators still start but are very slow.

## Privacy and safety
- The ADB shell in Creator can run any command on your phones. To switch it off on
  this computer, start with `node companion.mjs run --no-shell` or set
  `"allowShell": false` in `~/.desknoty-companion/config.json`. Every shell command
  is written to your Creator activity log.
- The pairing key is stored in `~/.desknoty-companion/config.json`, readable by you only.
- To disconnect a computer, remove it in Creator → Connected Computers.
- Browser profiles are ordinary Chrome profiles kept in
  `~/.desknoty-companion/browser-profiles`. Nothing is ever deleted automatically.
