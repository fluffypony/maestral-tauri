# Maestral for desktop

This repository contains the Tauri desktop app for Maestral. It provides one interface for macOS, Linux, and Windows. The Python sync service ships beside the app as a PyInstaller sidecar.

The app includes:

- a native tray menu with status, account usage, recent changes, pause controls, and notification snooze;
- a three-step setup flow for Dropbox access, the local folder, and selective sync;
- activity, sync issue, selective-sync, account, bandwidth, notification, and autostart controls;
- native notifications, single-instance handling, and signed app updates;
- a secure local action broker for future Finder, Explorer, and Nautilus adapters.

## Develop

Install Node 24 or newer, pnpm 11, the Rust stable toolchain, and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/).

```sh
pnpm install
pnpm test
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri dev
```

The Rust build creates an ignored sidecar stub when no daemon is staged. The stub exits at once, so the app can show its disconnected state.

Use the browser preview to inspect the full interface without a daemon:

```sh
pnpm dev
```

Open `http://127.0.0.1:1420/?demo`. Add `&setup=link`, `&setup=encryption`, `&setup=folder`, or `&setup=selective_sync` to inspect a setup step. Add `&encryption` to show an encrypted profile, or `&syncing` to inspect active sync progress. The mock module is available only in development builds.

## Daemon boundary

The app uses newline-delimited JSON-RPC 2.0 protocol version 1. It has no Pyro or in-process Python path. Rust applies a method allowlist before it connects to the daemon.

Unix systems use the per-config Maestral socket. Windows reads `%LOCALAPPDATA%/Maestral Data/<config>.endpoint` and accepts loopback addresses only. The TypeScript boundary checks handshake, snapshot, folder, issue, and sync-event values before the UI uses them.

The file-manager broker accepts short-lived owner-only request files and receives only a UUID during app activation. It supports Share, Copy Dropbox link, Stop syncing, and Choose folders. See the [adapter contract](docs/file-manager-actions.md).

## Build the sidecar

Build and stage the PyInstaller sidecar from a neighbouring `maestral-ng` checkout:

```sh
pnpm sidecar:build
```

Set `MAESTRAL_SOURCE` when the checkout is elsewhere. Set `MAESTRAL_PYTHON` to select the build interpreter. The script creates an isolated environment under `src-tauri/target`, checks the frozen CLI, and stages the target-suffixed binary.

PyInstaller cannot cross-compile. Run the build on macOS, Linux, or Windows for that operating system. `MAESTRAL_TARGET_TRIPLE` selects the target suffix. A universal macOS build also needs a universal Python interpreter and universal dependency wheels.

Build unsigned local packages with the real sidecar:

```sh
pnpm bundle:local
```

The command makes a macOS app bundle, Linux deb, RPM, and AppImage packages, or Windows installers on the matching host. It disables updater artefacts and distribution signing, so it does not need release secrets.

## Build a release

Tauri requires a permanent updater key pair. Keep the private key outside this repository. Embed its public half through `MAESTRAL_UPDATER_PUBLIC_KEY`, and pass the private half through Tauri's standard variable.

```sh
MAESTRAL_UPDATER_PUBLIC_KEY="$(cat /secure/path/maestral.pub)" \
TAURI_SIGNING_PRIVATE_KEY=/secure/path/maestral.key \
pnpm release:build
```

The release command builds and stages the sidecar before it runs Tauri. It stops before the build when an updater key is missing. Set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when the private key has a password.

macOS releases also require `APPLE_SIGNING_IDENTITY`, `APPLE_TEAM_ID`, and one complete set of Apple notarisation credentials. Use either `APPLE_API_ISSUER`, `APPLE_API_KEY`, and `APPLE_API_KEY_PATH`, or `APPLE_ID` and `APPLE_PASSWORD`. The build creates a Team-ID App Group entitlement, then checks both executable signatures. It does not use a provisioning profile. Keep all private values outside the repository.

The config creates a DMG on macOS, deb, RPM, and AppImage packages on Linux, and Windows installers. It also creates signed updater artefacts for the GitHub release endpoint.

## Build the Flatpak

First build the Linux packages with `pnpm bundle:local`. Use `pnpm release:build` instead when you have the release keys. Then install `flatpak`, `flatpak-builder`, and the GNOME 50 SDK. Run:

```sh
pnpm flatpak:build
flatpak build-bundle flatpak-repo maestral.flatpak org.getmaestral.maestral
```

The local manifest extracts the tested Tauri deb into the Flatpak. It pins the Flathub shared module used by Tauri's tray library. The sandbox can access the home folder because the sync service must read and write the selected Dropbox folder.

## Safety note

Never point Maestral and the official Dropbox app at the same local folder, even at different times. Use a separate folder such as `Dropbox (Maestral)`. The setup flow blocks the official client's default folder names.
