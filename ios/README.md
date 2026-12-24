# iOS Build Setup Notes

This documents the one-time environment setup needed to build PulseLibre with
Xcode on an Apple Silicon Mac with Homebrew's Ruby, and the issues
that had to be worked around. Kept here for future reference in case the
environment needs to be rebuilt or another machine hits the same problems.

## Prerequisites

- Node.js 18+ (repo tested with 20.14.0; `@react-native-community/cli` wants
  >=20.19.4 — not blocking, just prints an `EBADENGINE` warning)
- Full Xcode installed via the App Store (`/Applications/Xcode.app`), **not**
  just the Command Line Tools
- CocoaPods, installed per-project via Bundler (see below) — do not rely on a
  global Homebrew `pod`

## One-time machine setup

1. **Point `xcode-select` at full Xcode**, not the Command Line Tools:

   ```bash
   sudo xcode-select -switch /Applications/Xcode.app
   xcodebuild -version   # sanity check
   ```

   Without this, `xcodebuild` fails with "requires Xcode, but active
   developer directory ... is a command line tools instance".

2. **Use Homebrew's Ruby, not the system one.** macOS ships Ruby 2.6, which is too
   old for the gems in `Gemfile.lock` (nap 1.2, through CocoaPods, needs Ruby 3.3 or newer).
   Homebrew's Ruby brings a current Bundler with it.

   ```bash
   brew install ruby
   export PATH="$(brew --prefix ruby)/bin:$PATH"   # put this in ~/.zshrc for iOS work
   export LANG=en_US.UTF-8                         # CocoaPods needs a UTF-8 locale
   ```

3. **Install JS dependencies:**

   ```bash
   npm install
   ```

4. **Install CocoaPods + Ruby deps via Bundler, then the pods:**

   ```bash
   bundle install
   cd ios
   bundle exec pod install
   cd ..
   ```

   Always use `bundle exec pod install`, not a bare `pod install` — the
   project pins CocoaPods via the root `Gemfile`/`Gemfile.lock`.

## What was fixed in the repo config (already applied)

- **`.bundle/config`**: removed `BUNDLE_FORCE_RUBY_PLATFORM: 1`. This was a
  legacy Apple Silicon workaround that forced Bundler to compile native gems
  (`ffi`) from source instead of using precompiled binaries. Under current
  Xcode's clang assembler, that source build fails with
  `invalid CFI advance_loc expression`. Precompiled arm64 binaries work fine
  and are what should be used now.
- **`Gemfile.lock`**: lists the `arm64-darwin` platform, so Bundler takes the
  precompiled arm64 `ffi` instead of building it.
- **`Podfile.lock`**: has to follow the React Native version in `package-lock.json`.
  When React Native changes, `pod install` stops with "could not find compatible
  versions for pod"; run `bundle exec pod update --no-repo-update` and commit the file.

## Opening the project

Always open the **workspace**, not the `.xcodeproj` directly — CocoaPods
integrates dependencies via the workspace:

```bash
open ios/PulseLibre.xcworkspace
```

or from the repo root:

```bash
npx react-native run-ios
```

## Verifying the toolchain works

A full command-line build (mirrors what Xcode does) can be run with:

```bash
cd ios
xcodebuild -workspace PulseLibre.xcworkspace -scheme PulseLibre \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' build
```

Should end with `** BUILD SUCCEEDED **`.
