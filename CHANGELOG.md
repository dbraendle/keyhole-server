# Changelog

## 0.8.0

- New request `MOVE /f/<key>` with the target key in the header `X-Keyhole-Destination`. The plugin uses it for its trash, so moving a large video no longer goes through the phone.
- It never replaces anything. If the same bytes are at the target already, the source is removed (`204`); if anything else is there, both stay and the answer is `409`. A hard link makes the move itself safe (the source is removed only once the target exists); file systems without hard links fall back to a checked rename. The moved file gets the time of the move as modification time. Changes to stored files (finishing an upload, deleting, moving) run one at a time, so two opposite moves can never both drop their source and an upload arriving during a move is never removed or overwritten by it. A move left half-done by a crash (two hard links) is finished by the next one, also setting the time of the move. A move to another spelling of the same name on a case-insensitive disk changes nothing (400), also on Linux.
- Listing runs between changes and leaves out a file removed meanwhile, instead of failing with 500.
- The byte comparison behind `204` reads every range completely, also when the disk returns short reads. Across file systems (nested mounts) a move copies without replacing and then removes the source; on disks without hard links the time of the move is set before the rename.
- The target is a key, not a URL, so it works behind reverse proxies with a path prefix. The README lists the answers.
- Older plugins never send it; the plugin falls back to copying when a server does not know `MOVE` yet.

## 0.7.1

- Updates development dependencies (ESLint, typescript-eslint, Node types) and moves two build-time packages past published advisories (cross-spawn 7.1.2, minimatch 11.0.10). None of them is part of the server image; no functional change.

## 0.7.0

- The server lives in its own repository now (it was the `server/` folder of dbraendle/obsidian-keyhole). The image name `ghcr.io/dbraendle/keyhole-server` and the HTTP interface are unchanged.
- The image carries a build provenance attestation; the base image is pinned by digest.

Earlier versions were released together with the plugin and carry its version numbers (0.1.0 – 0.6.0). The server code itself is unchanged since 0.4.0.
