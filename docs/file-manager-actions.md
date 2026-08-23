# File-manager action contract

Finder, Explorer, and Nautilus integrations use the same local mailbox. An adapter reads the root manifest, writes one short-lived request, then activates Maestral with the request ID. It never puts a selected path on the command line.

This repository contains the broker and the app UI. Native adapters are built from the separate `maestral-file-actions` release unit. The signed macOS release embeds its Finder Sync extension in `Contents/PlugIns`.

On macOS, sign the app and its Finder adapter with the same Apple team. Give both artefacts the `<Apple Team ID>.org.getmaestral.maestral` App Group entitlement. This Team-ID group does not use a provisioning profile. Tauri also gives the bundled sync sidecar this entitlement because it uses one entitlement file for all executables. Unsigned local builds disable the shared mailbox.

On Windows 11, the build selects the Explorer-native DLL architecture. This can differ from the Tauri app architecture on ARM64 Windows. The MSI and NSIS installers place the DLL, helper, assets, and signed identity package beside `maestral.exe`. The MSI provisions the package for all users. The current-user NSIS installer registers it for that user. Both installers remove their registration before they remove the files.

Set `MAESTRAL_WINDOWS_CERTIFICATE_THUMBPRINT` for every Windows bundle. Set `MAESTRAL_WINDOWS_TIMESTAMP_URL` for a release build. The build reads the certificate subject from the current-user or local-machine personal store and uses it as the sparse-package publisher. If the certificate is in another store, set `MAESTRAL_WINDOWS_PACKAGE_PUBLISHER` to its exact subject. Set `MAESTRAL_FILE_ACTIONS_DIR` only when the adapter repository is not beside this repository.

The identity package must use a trusted production certificate for release. For a local package test, create a self-signed code-signing certificate. Import only its public certificate into `Cert:\LocalMachine\TrustedPeople` from an elevated PowerShell session. Do not import it into a trusted-root store. The local build accepts only the `UntrustedRoot` chain state, after it checks the Authenticode status and exact signer. Release builds always require strict SignTool chain verification. Remove the test certificate and package registration after the test. Microsoft documents the package format and registration in [Grant package identity by packaging with external location manually](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps). Its [package-signing guide](https://learn.microsoft.com/en-us/windows/msix/package/sign-msix-package-guide) documents the required local-machine trust store for test certificates.

## Root manifest

Maestral writes `roots.json` with owner-only access. Its location is:

- macOS: `~/Library/Group Containers/<Apple Team ID>.org.getmaestral.maestral/FileActions/roots.json`
- Linux: `$XDG_RUNTIME_DIR/maestral/file-actions/roots.json`, with the app data directory as a fallback
- Windows: `%LOCALAPPDATA%\Maestral Data\FileActions\roots.json`

The manifest expires after two minutes. Hide the Maestral menu when it is missing, expired, or invalid. It has this shape:

```json
{
  "version": 2,
  "expiresAtMs": 1800000120000,
  "requestDirectory": "/private/path/to/requests",
  "activationArgument": "--maestral-file-action",
  "actions": ["share", "copy_link", "view_on_dropbox", "stop_syncing", "choose_folders"],
  "roots": [
    {
      "rootId": "dropbox:maestral",
      "provider": "dropbox",
      "configName": "maestral",
      "localPath": "/Users/avery/Dropbox (Maestral)",
      "ignoreSymlinks": false
    }
  ]
}
```

Show one Maestral submenu only when every selected item belongs to the same listed root. Compare path components, not text prefixes. Use case-insensitive components on Windows. The broker repeats this check and rejects symbolic links, reparse points, root escapes, and paths from another root.

Map the actions to these labels for a Dropbox root:

- `share`: Share
- `copy_link`: Copy Dropbox link
- `view_on_dropbox`: View on Dropbox.com
- `stop_syncing`: Stop syncing
- `choose_folders`: Choose folders

Do not show Stop syncing for the root itself.

## Request

Create a lowercase canonical UUID v4. Write this JSON to an owner-only temporary file in `requestDirectory`, flush it, then rename it atomically to `<uuid>.json`:

```json
{
  "version": 2,
  "id": "d9428888-122b-4f94-8f4f-4b80f0b98811",
  "rootId": "dropbox:maestral",
  "action": "share",
  "paths": [
    "/Users/avery/Dropbox (Maestral)/Projects/brief.pdf"
  ],
  "createdAtMs": 1800000000000,
  "expiresAtMs": 1800000030000
}
```

Use an expiry of 30 seconds or less. A request can contain 1 to 100 absolute paths and must stay below 64 KiB. Preserve each native path exactly. Do not resolve Dropbox paths in an adapter.

On Unix, use mode `0600` for request files and `0700` for their directories. On Windows, grant access only to the current user. Do not use a symbolic link, hard link, or reparse point for a request.

Activate the app with only these two arguments:

```text
--maestral-file-action d9428888-122b-4f94-8f4f-4b80f0b98811
```

Maestral claims and deletes the request before it acts. It rejects reused IDs, unknown fields, stale timestamps, unsafe ownership, loose permissions, malformed paths, and oversized input. Copy link and View on Dropbox can run while the main window stays hidden. The other actions show the window.

## Product rules

The broker maps each local path to one exact provider path. The Dropbox client calls `list_shared_links` with `direct_only: true`, so a parent folder link never counts as an item link.

View on Dropbox accepts one item from a Dropbox root. It opens the encoded provider path on `dropbox.com`, without a dialog or shared-link request.

Copy link never creates a link. If an item has no direct link, Maestral says so and offers no creation control.

Share shows the link audience before creation. The first implementation creates a Public, Viewer link only after the user presses the confirmation button. Stop syncing also requires confirmation. In include mode, Maestral opens Choose folders when an exact change could alter sibling intent.
