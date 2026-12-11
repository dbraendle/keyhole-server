# Changelog

## 0.8.0

- New request `MOVE /f/<key>` with the target key in the header `X-Keyhole-Destination`. The plugin uses it for its trash, so moving a large video no longer goes through the phone. The target is a key, not a URL, so it works behind reverse proxies with a path prefix. The README lists the answers.
- It never replaces anything and never merges: if anything is at the target, even the same bytes, the answer is `409` and nothing changes. A hard link makes the move itself safe (the source is removed only once the target exists); file systems without hard links fall back to a checked rename, with the time of the move set first. Across file systems the answer is `501` and the plugin copies instead. A move left half-done by a crash is finished by the next one (`204`). The moved file gets the time of the move.
- Changes to stored files (finishing an upload, deleting, moving) and listings run one at a time, so an upload arriving during a move is never removed or overwritten by it, and a listing never shows a file under both names. Listings start at the folder the prefix names instead of the whole storage, leave out a file removed meanwhile, never follow a symbolic link out of the data folder, and answer 500 (never an empty list) when a folder or a file in it cannot be read. The data folder itself may be a symbolic link.
- Older plugins never send it; the plugin falls back to copying when a server does not know `MOVE` yet.

## 0.7.1

- Updates development dependencies (ESLint, typescript-eslint, Node types) and moves two build-time packages past published advisories (cross-spawn 7.1.2, minimatch 11.0.10). None of them is part of the server image; no functional change.

## 0.7.0

- The server lives in its own repository now (it was the `server/` folder of dbraendle/obsidian-keyhole). The image name `ghcr.io/dbraendle/keyhole-server` and the HTTP interface are unchanged.
- The image carries a build provenance attestation; the base image is pinned by digest.

Earlier versions were released together with the plugin and carry its version numbers (0.1.0 – 0.6.0). The server code itself is unchanged since 0.4.0.
