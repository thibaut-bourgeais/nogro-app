# Nogro native (Android shell)

Capacitor wrapper around the PWA at the repo root. **The browser version stays the reference**: this folder only packages it, and no web file is duplicated by hand (`native/www` is generated and git-ignored).

## Prerequisites

Node.js LTS, JDK 17+, Android Studio (Android SDK). The phone needs developer options and USB debugging for direct installs.

## First time

```sh
cd native
npm install
npx cap add android   # once; creates native/android
npm run sync          # copies the web files and updates the Android project
npm run open          # opens Android Studio; press Run with the phone plugged in
```

## After changing the web app

```sh
cd native && npm run sync
```

Then Run again in Android Studio. The Pages deploy and the Android app are independent: pushing to `main` updates the browser version only.
