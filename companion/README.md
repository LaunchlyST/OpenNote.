# Desknoty Creator companion

Runs Android phones on your own computer and shows them live in your
Desknoty Creator dashboard. Your phones run on your hardware, so there is no
cloud phone fee and no limit on how many profiles you save.

## Needs
- Windows 10/11 (macOS and Linux also work)
- Node.js 20 or newer: https://nodejs.org
- Android Studio (it installs the Android Emulator, `adb` and Android system images):
  https://developer.android.com/studio. In Android Studio open
  *More Actions → SDK Manager* and install at least one system image
  (for example "Google APIs Intel x86_64 Atom System Image", Android 14).
- Hardware virtualisation switched on (Windows: "Windows Hypervisor Platform").
  Each phone needs about 2 CPU cores and 2–4 GB of RAM while it runs.

## Set up
1. Unzip this folder and open a terminal in it.
2. `npm install`
3. In Desknoty: Creator → Connected Computers → **Get pairing code**.
4. `node companion.mjs pair YOURCODE --server https://desknoty.com --name "My PC"`
5. `node companion.mjs run` (on Windows you can double-click `start-windows.bat`).

Leave it running while you use Creator. It only makes an outgoing, encrypted
connection to Desknoty and opens no ports on your computer.

## Privacy and safety
- The pairing key is stored in `~/.desknoty-companion/config.json`, readable by you only.
- To disconnect a computer, remove it in Creator → Connected Computers.
- Browser profiles are ordinary Chrome profiles kept in
  `~/.desknoty-companion/browser-profiles`. Nothing is ever deleted automatically.
