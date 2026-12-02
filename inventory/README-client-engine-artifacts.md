# Client engine artifacts

`client-engine-artifacts.json` pins the existing v1/prod platform packages without committing their binaries. On 2026-12-03 all ten exact npm versions were downloaded, checked against npm's SHA-512 integrity, and their 28 resource files matched the fixed prod Git blobs by SHA-256 and size. The packages are WireGuard `0.1.2` and Mihomo `0.1.6`; these package versions are distinct from the upstream engine versions.

The preparation command does **not** install or run an engine, run npm lifecycle scripts, elevate, or change networking. It defaults to WireGuard for the current platform. Mihomo is an explicit optional artifact, not an enabled product feature.

```sh
# Native platform, WireGuard only
node scripts/prepare-client-engines.mjs

# Prepare another platform's package, without executing it
node scripts/prepare-client-engines.mjs --platform darwin --arch arm64

# Explicit optional engine
node scripts/prepare-client-engines.mjs --platform win32 --arch x64 --engines wireguard,mihomo

# Reuse independently verified cached files; never access the network
node scripts/prepare-client-engines.mjs --offline

# Import exact resources from a read-only L1 checkout or equivalent exported tree
node scripts/prepare-client-engines.mjs --source-root /absolute/path/to/L1 --offline
```

Supported targets are Windows x64, macOS arm64/x64 and Linux arm64/x64. A Mac universal package must explicitly prepare both Mac architectures. No command implicitly downloads every platform.

By default archives and prepared outputs live under the ignored `.state/client-engines/` directory. `--cache-dir` chooses another cache; `--output-dir` materializes a standalone packaging tree. Existing outputs require this tool's matching marker and every expected checksum; foreign directories, unknown files, damaged resources and linked paths are rejected and preserved. Failed downloads and extraction do not publish a half-prepared output. An interrupted process may leave a uniquely named staging directory, which is never treated as ready and does not block a new attempt.

An offline local source uses the original layout, for example `electron-plugin/packages/wireguard-engines/win32-x64/resources/wireguard/win32-x64/wg.exe`. Executables, compressed engines and scripts must match their pinned bytes exactly. Only declared license/README text may normalize a Windows checkout's CRLF to the pinned LF bytes. Source files are never modified. The checked-in supplemental Mihomo license/notice also has its own pinned SHA-256 and size.

## Packaging API

```js
import { prepareClientEngines } from '../scripts/lib/engine-artifacts.mjs';

const prepared = await prepareClientEngines({
  platform: 'win32', arch: 'x64', engines: ['wireguard'],
  // cacheDir, outputDir, sourceRoot, offline, signal and onProgress are optional.
});
const wireguard = prepared.packages.find(pkg => pkg.engine === 'wireguard');
// wireguard.resourcesDirectory contains wg.exe, wireguard.exe and their notices.
// prepared.extraResources is suitable for electron-builder's extraResources.
```

The result contains `schemaVersion`, `manifestDigest`, `platform`, `arch`, `root`, `packages` and `extraResources`. Each package includes `name`, `version`, `engine`, `packageDirectory`, `resourcesDirectory` and pinned `files` metadata. Generated package manifests retain the old `@qpjoy/electron-core-wireguard-engine-*` / `@qpjoy/electron-plugin-tunnel-engine-*` names and `resources/wireguard|engine/<platform>-<arch>` paths. They contain no lifecycle scripts. Consumers may use the returned paths directly or place these package directories in their own packaging dependency layout.

The Windows WireGuard binaries remain identical to the existing installer pins. The original Mihomo packages contain no full license text, so preparation adds the fixed upstream GPL text and version/source notices into the copied resource directory. Existing WireGuard GPL/MIT files are retained and verified. Packaging must copy the whole resource directory, including these texts.

Updates are explicit: verify an exact release from the publisher, compare the intended resource files, update archive and resource SHA-256/size pins and provenance, preserve the corresponding license/source notices, then run `node --test scripts/test/engine-artifacts.test.mjs` plus real artifact preparation. Do not update only the URL or take a newly downloaded digest as sufficient evidence of an intended engine upgrade. Network tests prove acquisition and byte identity, not that the engine runs correctly on another OS.
