# Changelog

## 0.8.0

- New request `MOVE /f/<key>` with the target key in the header `X-Keyhole-Destination`. The plugin uses it for its trash, so moving a large video no longer goes through the phone. It never replaces a file: a hard link fails if the target exists (`412`), and the source is removed only once the link is in place. File systems without hard links fall back to a checked rename. The target is a key, not a URL, so it works behind reverse proxies with a path prefix.
- Plugins without trash support, and older plugins, are unaffected; plugins with it fall back to copying when a server does not know `MOVE` yet.

## 0.7.0

- The server lives in its own repository now (it was the `server/` folder of dbraendle/obsidian-keyhole). The image name `ghcr.io/dbraendle/keyhole-server` and the HTTP interface are unchanged.
- The image carries a build provenance attestation; the base image is pinned by digest.

Earlier versions were released together with the plugin and carry its version numbers (0.1.0 – 0.6.0). The server code itself is unchanged since 0.4.0.
