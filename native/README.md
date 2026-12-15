# Nogro native (Android shell)

Capacitor wrapper around the PWA at the repo root. **The browser version stays the reference**: this folder only packages it, and no web file is duplicated by hand (`native/www` is generated and git-ignored).

## Prerequisites

Node.js LTS, JDK 21 (Capacitor 9 needs it), the Android SDK command-line tools (no IDE needed; install `platforms/android-37.0`, `build-tools/37.0.0` and `platform-tools` with `sdkmanager`), `JAVA_HOME` and `ANDROID_HOME` set. The phone needs developer options and USB debugging for direct installs.

## First time

```sh
cd native
npm install
npx cap add android   # once; creates native/android
npm run sync          # copies the web files and updates the Android project
# Android Studio is optional (`npm run open`). From the command line:
cd android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## After changing the web app

```sh
cd native && npm run sync
```

Then Run again in Android Studio. The Pages deploy and the Android app are independent: pushing to `main` updates the browser version only.
