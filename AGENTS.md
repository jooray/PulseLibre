# AGENTS.md

Guidance for coding agents (and people) working in this repository. It is enough to cut a
release from the repo alone.

## Project Overview

PulseLibre is a React Native mobile application that controls the Pulsetto vagal nerve stimulation device via Bluetooth Low Energy (BLE). The app provides a simple interface to set device strength (1-9), pick a program or run a timer, and monitor battery/charging status without requiring internet connectivity or cloud services. The app has **no INTERNET permission**, by design: the support ask opens the checkout in the browser through `Linking.openURL`.

## Git remote

The only remote is named **`upstream`**, and it is our own repo, `jooray/PulseLibre` (there is
no other upstream). Push with `git push upstream main`. Third-party PRs arrive on that repo;
read them line by line before merging (see the custom-profiles PR #4).

## Environment Setup

### Java / JDK Configuration (IMPORTANT)

Gradle here is **8.10.2**, which does not run on Java 25 or newer. Android Studio's bundled
JBR is currently Java 25, so it fails at `settings.gradle` line 2 with
`Error resolving plugin [id: 'com.facebook.react.settings'] > 25.0.4.1`. Use JDK 17:

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
```

Check with `"$JAVA_HOME/bin/java" -version` (17.x) before any `./gradlew` command. Once the
Gradle wrapper is upgraded to a version that supports the JBR, go back to Android Studio's
JBR (`/Applications/Android Studio.app/Contents/jbr/Contents/Home`).

### APK Signing

Release builds are signed using the keystore at `~/.apk-signing-keystore/`:
- Keystore file: `my-release-key.jks`
- Configuration: `signing.properties` (contains storeFile, storePassword, keyAlias, keyPassword)

The `android/app/build.gradle` automatically reads from this location.

## Common Commands

### Development

```bash
# Start Metro bundler
npm start

# Run on Android
npx react-native run-android

# Run on iOS (macOS only)
bundle install   # Ruby 3.3+, see ios/README.md
cd ios && bundle exec pod install && cd ..
npx react-native run-ios
```

### Building

```bash
# Build Android release APK (MUST set JAVA_HOME first, see above)
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
cd android && ./gradlew --stop && ./gradlew clean assembleRelease --no-daemon
# Output: android/app/build/outputs/apk/release/app-release.apk (about 3 minutes, ~50 MB)
```

Note: Using `--no-daemon` and `--stop` prevents Gradle daemon cache issues when switching Java versions.

Verify the signature and the manifest of every release build:

```bash
BT=$(ls -d ~/Library/Android/sdk/build-tools/* | tail -1)
"$BT/apksigner" verify --print-certs android/app/build/outputs/apk/release/app-release.apk | grep "certificate SHA-256"
# must be 79750fb49349ec3729be5a3e825507a15e47c6d987e854ae91d5d50a20b3a24d (the shared publisher key)
"$BT/aapt2" dump badging android/app/build/outputs/apk/release/app-release.apk | grep -E "^package|uses-permission"
# versionName/versionCode as bumped; no android.permission.INTERNET
```

### Code Quality

```bash
npm run lint   # eslint, must be clean
npm test       # jest: __tests__/App.test.tsx and __tests__/supportEngine.test.js
```

`__tests__/supportEngine.test.js` runs `support/engine.js` against
`support/engine-vectors.json`, a copy of `spec/engine-vectors.json` from the shared
`support-widget` project. Keep the copy byte-identical to the spec
(`cmp support/engine-vectors.json ../support-widget/spec/engine-vectors.json`); when the spec
changes, update the copy and the engine together.

### Releasing

The version is defined in two places, which must agree:

- `package.json` → `"version"` (and `package-lock.json`, via `npm install --package-lock-only`)
- `android/app/build.gradle` → `versionCode` (integer, must increase every release, or Android
  and Zapstore refuse the update) and `versionName` (string, same as package.json)

Release sequence:

1. `git fetch upstream` and make sure local `main` contains `upstream/main` (a merged PR may
   be there that local main lacks; rebase unpushed local work on top).
2. Bump the versions above. Run `npm run lint` and `npm test`.
3. Build the release APK and verify it (Building section).
4. Commit, tag, push (fast-forward only):
   ```bash
   git add android/app/build.gradle package.json package-lock.json   # plus the changed sources
   git commit -m "..."
   git tag vX.Y.Z
   git push upstream main && git push upstream vX.Y.Z
   ```
5. GitHub release with the APK attached. Notes are for users: what changed, in plain
   sentences, crediting outside contributors by name and PR number. Zapstore takes its
   release notes from this GitHub release (`metadata_sources: github`).
   ```bash
   gh release create vX.Y.Z --repo jooray/PulseLibre --title vX.Y.Z --notes-file notes.md \
     android/app/build/outputs/apk/release/app-release.apk
   ```
   Keep the asset name `app-release.apk`: the README's "Direct APK" line refers to it.
6. Publish to Zapstore (section below), then verify:
   ```bash
   timeout 40 ~/go/bin/nak req -k 30063 -a dab6c6065c439b9bafb0b0f1ff5a0c68273bce5c1959a4158ad6a70851f507b6 \
     -t d=com.pulselibre@X.Y.Z wss://relay.zapstore.dev | grep -o '"d","[^"]*"'
   ```
   A healthy answer is `"d","com.pulselibre@X.Y.Z"`. Without `timeout` the query can hang
   instead of exiting after the stored events.
7. Links: README, Obtainium and the showcase all point to `releases/latest` or the Zapstore
   page, so a release needs no link edits.

### Zapstore Publishing

PulseLibre is listed on Zapstore at [zapstore.dev/apps/com.pulselibre](https://zapstore.dev/apps/com.pulselibre). The Zapstore listing is updated by publishing a signed Nostr event that references the new GitHub release.

**CLI:** the publisher is `zsp` (installed via `go install github.com/zapstore/zsp@latest`).

- Binary path on this machine: `/Users/juraj/go/bin/zsp` (Go bin dir is in PATH).
- Project config lives at `zapstore.yaml` in the repo root — `metadata_sources: github` means the tool fetches metadata and the APK from the latest GitHub release of `jooray/PulseLibre`.
- Bunker signing state is stored at `~/Library/Application Support/zsp/bunker-keys/<hex-pubkey>.key`. The hex matches the Nostr pubkey behind the `pubkey:` field in `zapstore.yaml`.

**Signer:** publishing signs events via a NIP-46 bunker — in practice, **Amber on the phone**. Amber does not need to be open: each signing request arrives on the phone as a push notification, which Juraj opens and accepts. An unanswered request times out with `failed to sign auth event: context canceled`.

The bunker URL is `SIGN_WITH` in this repo's `.env` (gitignored; never print or commit it).

**Publish command** (run from project root, after the GitHub release exists). From an agent
shell use `--quiet`: it skips the interactive "Publish now" menu (which needs a TTY) and
bunker signing still works. It prints nothing on success, so check the exit code and the
relay (Releasing, step 6). Run it in the background; it waits for the Amber approvals.
```bash
SIGN_WITH="$(sed -n 's/^SIGN_WITH=//p' .env)" ~/go/bin/zsp publish --quiet --skip-preview zapstore.yaml; echo "exit $?"
```
In a real terminal the plain `zsp publish --skip-preview zapstore.yaml` works too.

- `--skip-preview` skips the browser confirmation page.
- The tool downloads the APK from the latest GitHub release, uploads the icon to the Blossom CDN, then publishes Nostr events to `wss://relay.zapstore.dev`.

**Verifying config without publishing:**
```bash
zsp publish --check zapstore.yaml
# Prints {"package_id":"com.pulselibre"} on success
```

**Troubleshooting:**
- `failed to sign auth event: context canceled` → a signing request went unanswered. Accept the Amber notification and re-run.
- A silent stall with no error → zsp's "Publish now" menu waiting for Enter, not Amber (no notification arrives because nothing was sent).
- Bunker session lost → re-link with `zsp publish --wizard` (interactive).

## Application Architecture

### Single-File Structure

This is a simple React Native app with almost all logic in `App.js` (the actual entry point; `App.tsx` is a template remnant). The architecture is intentionally minimal and monolithic.

### BLE Communication

**Service & Characteristics:**
- Service UUID: `6e400001-b5a3-f393-e0a9-e50e24dcca9e` (UART)
- RX Characteristic (Write): `6e400002-b5a3-f393-e0a9-e50e24dcca9e`
- TX Characteristic (Notify): `6e400003-b5a3-f393-e0a9-e50e24dcca9e`

**Protocol Commands:**
- `D\n` - Activate device
- `0\n` - Deactivate device
- `1-9\n` - Set strength level
- `Q\n` - Query battery voltage
- `u\n` - Query charging status

**Response Parsing:**
- Battery: `Batt:X.XX` where X.XX is voltage (2.5V-3.95V mapped to 0-100%)
- Charging: Raw bytes `0x75 0x01 0x30` (not charging) or `0x75 0x01 0x31` (charging)

### State Management

All state managed via React hooks in the main component:
- `connectedDevice` - BLE device connection
- `strength` - Current intensity (1-9)
- `timer` - Session duration in minutes
- `remainingTime` - Countdown in seconds
- `isRunning` - Whether timer is active (for the screen; timers and listeners read `sessionRef`)
- `battery`/`charging` - Device status
- `selectedProgram` - Program picked in the program row (`PROGRAMS` in `App.js`; each only sets the timer, the device has no modes). Cleared when the timer is changed by hand; stored with each session in the log.

### Support ask

`support/engine.js` (shared logic, tested against the vectors above) decides when the
optional "support the project" card appears after a finished session that counts
(`MIN_COUNTING_SECONDS`); `support/SupportAsk.js` is the card. State is local only
(AsyncStorage key `support.v1`). The card and the "Support the project" link open the
hackyourself.io checkout in the browser; the app makes no network call itself.

### Permission Handling

- **Android**: Requires `BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`, and `ACCESS_FINE_LOCATION`
- **iOS**: `PERMISSIONS.IOS.BLUETOOTH`, set up through `setup_permissions` in `ios/Podfile` (see `ios/README.md`)
- App explicitly does NOT request internet permission (privacy feature)

## Key Dependencies

- `react-native-ble-plx` - BLE communication
- `react-native-permissions` - Permission management
- `@react-native-community/slider` - Strength control UI
- `buffer` - Base64 encoding for BLE commands


**`image-size` override caveat:** `package.json` overrides Metro's `image-size` to 2.x (CVE-2025-71329). Metro 0.81 calls the 1.x API (`require('image-size')(path)`), which 2.x no longer exports, so bundling any image asset (`require('./foo.png')`) fails with `getImageSize is not a function`. The app currently bundles no images. If you add one, remove the `metro.image-size` override first (or upgrade to a Metro version that supports image-size 2.x).

## Device-Specific Notes

The Pulsetto device:
- Advertises with name prefix "Pulsetto"
- All "modes" (Stress, Pain, Burnout, etc.) in the original app are identical - only strength and duration differ
- Battery voltage range: 2.5V (empty) to 3.95V (full)
- Commands must be terminated with `\n`
- Responses arrive via TX characteristic notifications

## Background Keep-Alive System

The app implements automatic keep-alive functionality to prevent the device from timing out:

**Keepalive Interval**: Every 10 seconds while device is running, the app sends the current strength level command to keep the device active.

**Status Polling**: Every 30 seconds when connected, the app polls battery and charging status to maintain fresh data.

**App State Handling**: When the app returns to foreground from background, it automatically refreshes device status.

**Implementation Details**:
- Uses React refs for interval management (`keepaliveRef`, `statusPollRef`)
- AppState listener monitors app foreground/background transitions
- All intervals are properly cleaned up on component unmount
- Keepalive only runs when device is actively running a session

## Sessions and Lost Connections

These rules decide when the device stimulates. `__tests__/session.test.js` checks each of them
on the commands sent to the BLE mock; keep it that way when changing them.

- Every start, resume, stop and lost connection takes a new number in `runRef`. A start
  sequence checks it before each command, so nothing follows a stop.
- A session continues by itself only on its own device, and only when the connection is back
  within 30 seconds (`RESUME_WINDOW`). Otherwise it ends and the user has to press Start.
- A device that has not received its whole stop is kept in `stopOwed`: the stop is repeated on
  the same connection, then the connection is dropped and the stop sent on the next one. Until
  then the screen says so, Start does nothing on that device, and for the first 20 seconds of a
  scan other devices are ignored.
- Only one stop is sent at a time (`stopDevice`); closing the app waits for it before
  disconnecting.
- A session resumes at the last strength the device got, or lower if the user lowered it since.
  The calibration pulse of a resume stays within that strength; Start keeps the vendor's 5.
- The countdown follows the clock, and each tick takes at least a second, so a phone clock set
  back does not make a session longer. React Native pauses JS timers in the background, so a
  session that runs out there is stopped only when the app runs again.
- Start does nothing for a second after a session, because of a double tap on Stop.

## UI/UX Design

The redesigned UI features:
- **Status Bar**: Shows connection status (with indicator dot), battery percentage, and charging state
- **Timer Card**: Large, readable timer with +/- buttons and progress bar during sessions
- **Strength Card**: Slider with visual level indicators (1-9) and large badge showing current value
- **Custom Buttons**: TouchableOpacity-based buttons with proper visual feedback
- **Dark Mode**: Full support with carefully selected color palettes
- **Visual Hierarchy**: Card-based layout with proper spacing and shadows

## Development Notes

- The app intentionally has no network functionality for privacy
- Location permission is required for BLE scanning on Android (platform requirement)
- Timer automatically stops device when reaching zero
- Strength can be adjusted in real-time while device is running
- Background polling ensures device stays active even when app is backgrounded (iOS/Android limitations may apply)
- All UI components use modern React Native patterns (hooks, TouchableOpacity instead of Button)
