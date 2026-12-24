# Fantrax Mobile Redesign

A cleaner mobile UI for [Fantrax](https://www.fantrax.com) (NBA), delivered as an Android app and as a userscript. Unofficial and not affiliated with Fantrax.

The Analyzer can switch between the current and next matchup. Next-week projections assume both teams set their lineups to maximize games; current-week projections use the opponent's actual lineup. On the Matchups Summary tab, use the arrows beside the date to browse scoring periods.

## Install

**Android app** (Android 8.0+)
1. Download `fantrax-redesign.apk` from the [latest release](../../releases/latest) and open it.
2. Allow "Install unknown apps" for the app you opened it from.
3. Open **Fantrax** and log in with email and password (Google sign-in may be blocked inside a WebView).

The app updates itself:
- The redesign (CSS/JS) is fetched from the latest release on every launch and applied on the next launch.
- When a new app version is released, the app asks you to install it.

**Userscript** (Safari on iOS with the Userscripts or Tampermonkey extension, or Firefox on Android with Violentmonkey/Tampermonkey)

Open [fantrax-redesign.user.js](../../releases/latest/download/fantrax-redesign.user.js) in your userscript manager. It updates from the same URL.

## Develop

```
npm install
node launch.mjs            # headed, iPhone-emulated browser with a persistent login profile
node apply.mjs             # inject styles/ and scripts/ into the running page
node build.mjs             # bundle dist/fantrax-redesign.user.js
```

### Preview on iPhone

Push changes to the `dev` branch. GitHub Actions publishes a development userscript at:

`https://dorzazon8.github.io/fantrax-redesign/fantrax-redesign.user.js`

Install that URL in Safari's Userscripts extension. The dev script is named **Fantrax Mobile Redesign (Dev)** and updates from the same URL after each successful deployment. Wait for the **Publish dev userscript** workflow to finish, then check for updates in Userscripts and reload Fantrax. Disable the production userscript while testing so both versions do not run at once.

The preview is public because this repository is public. Production userscript releases remain unchanged and continue to publish only from version tags.

Android app: `android/` (plain WebView, no framework). Build with `cd android && ./gradlew assembleDebug`; `android/dev-emulator.sh` boots an emulator and installs it.

## Release

Merging changes to `styles/`, `scripts/`, `android/` or `build.mjs` into `main` publishes a release automatically: GitHub Actions bumps the patch version of the latest tag, builds the userscript and a signed APK, and attaches both to the new release. For a minor or major bump, push a tag yourself (`git tag v1.3.0 && git push origin v1.3.0`).

Required repository secrets: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Keep a backup of the keystore: an APK signed with a different key cannot update an installed one.
