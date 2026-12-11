/**
 * Keyhole server: a minimal private file store for the Keyhole Obsidian plugin.
 *
 *   PUT    /f/<key>   upload (bearer token)
 *   GET    /f/<key>   download (bearer token or signed URL), supports Range
 *   HEAD   /f/<key>   metadata
 *   DELETE /f/<key>   delete (bearer token)
 *   MOVE   /f/<key>   move to the key in X-Keyhole-Destination (bearer token), never overwrites
 *   GET    /health    liveness check, no auth
 *
 * No dependencies beyond Node.js. Put it behind a TLS-terminating reverse proxy.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { safeEqual, verifySignature } from "./sign.ts";

export interface Config {
	dataDir: string;
	tokens: string[];
	maxUploadBytes: number;
	port: number;
	host: string;
}

const KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isValidKey(key: string): boolean {
	if (key.length === 0 || key.length > 512) return false;
	return key.split("/").every((s) => KEY_SEGMENT.test(s) && !s.includes(".."));
}

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	heic: "image/heic",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	ogg: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	pdf: "application/pdf",
	txt: "text/plain; charset=utf-8",
};

function mimeOf(key: string): string {
	const ext = key.split(".").pop()?.toLowerCase() ?? "";
	return MIME[ext] ?? "application/octet-stream";
}

/** Headers on every response: nothing served here may run scripts or be framed. */
function baseHeaders(res: ServerResponse): void {
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

function send(res: ServerResponse, status: number, body = ""): void {
	res.statusCode = status;
	res.setHeader("Content-Type", "text/plain; charset=utf-8");
	res.end(body ? `${body}\n` : undefined);
}

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | "invalid" {
	if (!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === "" && m[2] === "")) return "invalid";
	let start: number;
	let end: number;
	if (m[1] === "") {
		const suffix = Number(m[2]);
		if (suffix === 0) return "invalid";
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
	}
	if (start > end || start >= size) return "invalid";
	return { start, end };
}

export function createHandler(config: Config) {
	const root = resolve(config.dataDir);
	// Changes to the stored files (finishing an upload, deleting, moving) happen one at a time,
	// so a move never sees a file change under it. Uploads stream to a temp file outside of it.
	let changes: Promise<unknown> = Promise.resolve();
	function change<T>(fn: () => Promise<T>): Promise<T> {
		const run = changes.then(fn);
		changes = run.catch(() => undefined);
		return run;
	}

	function pathFor(key: string): string {
		const full = resolve(root, ...key.split("/"));
		if (!full.startsWith(root + sep)) throw new Error("path escapes data dir");
		return full;
	}

	function bearerOk(req: IncomingMessage): boolean {
		const header = req.headers.authorization ?? "";
		const m = /^Bearer (.+)$/.exec(header);
		const token = m?.[1];
		return token !== undefined && config.tokens.some((t) => safeEqual(t, token));
	}

	return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		baseHeaders(res);
		const url = new URL(req.url ?? "/", "http://localhost");
		const method = req.method ?? "GET";

		if (url.pathname === "/health") return send(res, 200, "ok");
		if (!url.pathname.startsWith("/f/")) return send(res, 404, "not found");

		// GET /f/?list=1[&prefix=…] → JSON list of stored files (bearer token only).
		if (url.pathname === "/f/" && method === "GET" && url.searchParams.has("list")) {
			if (!bearerOk(req)) {
				res.setHeader("WWW-Authenticate", 'Bearer realm="keyhole"');
				return send(res, 401, "unauthorized");
			}
			const prefix = url.searchParams.get("prefix") ?? "";
			const files: { key: string; size: number; lastModified: number }[] = [];
			// Listed between changes, so a file in the middle of a move never shows up twice;
			// a file removed meanwhile (stat fails) is simply left out.
			let listed = true;
			await change(async () => {
				// Start at the deepest folder the prefix names, not at the root of the storage. It must
				// be a real folder inside the data folder (no symbolic link leading elsewhere). A folder
				// that does not exist lists nothing; any other error is an error, never an empty list.
				const folder = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
				if (folder && !isValidKey(folder.slice(0, -1))) return;
				const start = folder ? pathFor(folder.slice(0, -1)) : root;
				// The data folder itself may be a symbolic link (a common setup); folders below it
				// must not be links leading somewhere else.
				const info = await (start === root ? stat(start) : lstat(start)).catch((err: NodeJS.ErrnoException) => {
					if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
					throw err;
				});
				if (!info?.isDirectory()) return;
				if (start !== root && !(await realpath(start)).startsWith((await realpath(root)) + sep)) return;
				const entries = await readdir(start, { recursive: true, withFileTypes: true });
				for (const entry of entries) {
					if (!entry.isFile() || entry.name.startsWith(".upload-")) continue;
					const full = join(entry.parentPath, entry.name);
					const key = relative(root, full).split(sep).join("/");
					if (!key.startsWith(prefix) || !isValidKey(key)) continue;
					// A file removed meanwhile (ENOENT) is left out; any other error fails the listing.
					const info = await stat(full).catch((err: NodeJS.ErrnoException) => {
						if (err.code === "ENOENT") return null;
						throw err;
					});
					if (info) files.push({ key, size: info.size, lastModified: info.mtimeMs });
				}
			}).catch(() => {
				listed = false;
			});
			// A folder that cannot be read is an error, never an empty list: a client deciding
			// what may be deleted must not take "could not look" for "nothing there".
			if (!listed) return send(res, 500, "listing failed");
			res.statusCode = 200;
			res.setHeader("Content-Type", "application/json");
			res.setHeader("Cache-Control", "no-store");
			res.end(JSON.stringify(files));
			return;
		}

		let key: string;
		try {
			key = decodeURIComponent(url.pathname.slice(3));
		} catch {
			return send(res, 400, "bad key");
		}
		if (!isValidKey(key)) return send(res, 400, "bad key");
		const file = pathFor(key);

		const signed =
			(method === "GET" || method === "HEAD") &&
			url.searchParams.has("ks") &&
			verifySignature(config.tokens, "GET", key, Number(url.searchParams.get("ke")), url.searchParams.get("ks") ?? "");
		if (!signed && !bearerOk(req)) {
			res.setHeader("WWW-Authenticate", 'Bearer realm="keyhole"');
			return send(res, 401, "unauthorized");
		}

		if (method === "GET" || method === "HEAD") {
			let info;
			try {
				info = await stat(file);
			} catch {
				return send(res, 404, "not found");
			}
			if (!info.isFile()) return send(res, 404, "not found");
			res.setHeader("Content-Type", mimeOf(key));
			res.setHeader("Accept-Ranges", "bytes");
			// Keys are content-addressed, so a file never changes.
			res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
			res.setHeader("Content-Disposition", "inline");
			const range = parseRange(req.headers.range, info.size);
			if (range === "invalid") {
				res.setHeader("Content-Range", `bytes */${info.size}`);
				return send(res, 416, "range not satisfiable");
			}
			const start = range?.start ?? 0;
			const end = range?.end ?? info.size - 1;
			res.statusCode = range ? 206 : 200;
			if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
			res.setHeader("Content-Length", String(info.size === 0 ? 0 : end - start + 1));
			if (method === "HEAD" || info.size === 0) return void res.end();
			await pipeline(createReadStream(file, { start, end }), res);
			return;
		}

		if (method === "PUT") {
			const declared = Number(req.headers["content-length"] ?? "NaN");
			if (Number.isFinite(declared) && declared > config.maxUploadBytes) return send(res, 413, "too large");
			await mkdir(dirname(file), { recursive: true });
			const tmp = join(dirname(file), `.upload-${randomUUID()}`);
			let received = 0;
			req.on("data", (chunk: Buffer) => {
				received += chunk.length;
				if (received > config.maxUploadBytes) req.destroy(new Error("too large"));
			});
			try {
				await pipeline(req, createWriteStream(tmp, { flags: "wx", mode: 0o600 }));
				await change(() => rename(tmp, file));
			} catch {
				await rm(tmp, { force: true });
				if (received > config.maxUploadBytes) return send(res, 413, "too large");
				return send(res, 500, "upload failed");
			}
			return send(res, 201, "created");
		}

		if (method === "DELETE") {
			await change(() => rm(file, { force: true }));
			return send(res, 204);
		}

		// MOVE: the plugin's trash. The target is a key (not a URL), so it works behind
		// reverse proxies that serve the server under a path prefix.
		if (method === "MOVE") {
			let target: string;
			try {
				target = decodeURIComponent(String(req.headers["x-keyhole-destination"] ?? ""));
			} catch {
				return send(res, 400, "bad destination");
			}
			if (!isValidKey(target) || target === key) return send(res, 400, "bad destination");
			// One change at a time: two opposite moves of identical files must not both drop their
			// source, and an upload must not land between the link and the removal of the source.
			const status = await change(() => move(file, pathFor(target)));
			const text = { 201: "moved", 204: "", 400: "same file", 404: "not found", 409: "something is at the destination", 501: "cannot move across file systems" };
			return send(res, status, text[status]);
		}

		res.setHeader("Allow", "GET, HEAD, PUT, DELETE, MOVE");
		return send(res, 405, "method not allowed");
	};
}

/**
 * Moves a file without ever replacing another one. The answer is the HTTP status:
 * - 201: moved. The target gets the current time as modification time (it was moved now).
 * - 204: a move left half-done by a crash (two hard links to one file) was finished.
 * - 404: no file at the source.
 * - 409: something is at the target (a file, even with the same bytes, a folder, a file
 *   where a folder would have to be); nothing changes. A move never merges into an existing
 *   file: that would turn any copy at the target into the last one without the caller knowing.
 * - 400: source and target are the same file (e.g. a case variant on a case-insensitive disk).
 * - 501: the target is on another file system; the caller copies instead.
 * A hard link fails if the target exists, and the source is only removed once the link is in
 * place. File systems without hard links (some network shares) fall back to a checked rename.
 */
export async function move(from: string, to: string): Promise<201 | 204 | 400 | 404 | 409 | 501> {
	const source = await stat(from).catch(() => null);
	if (!source?.isFile()) return 404;

	const settle = async (): Promise<204 | 400 | 409> => {
		const target = await stat(to).catch(() => null);
		if (!target) return 409;
		if (target.ino === source.ino && target.dev === source.dev) {
			// The same directory entry under another spelling (case-insensitive disk): nothing to do.
			// A file with a single link cannot be two hard links; Linux realpath does not fold
			// case on such disks, so the link count decides.
			if (source.nlink < 2 || (await realpath(from)) === (await realpath(to))) return 400;
			// Two hard links to one file, e.g. left by a crash between link and rm: finish the move,
			// including the time of the move.
			const now = new Date();
			await utimes(to, now, now);
			await rm(from, { force: true });
			return 204;
		}
		return 409;
	};

	if (await stat(to).then(() => true, () => false)) return settle();
	try {
		await mkdir(dirname(to), { recursive: true });
		await link(from, to);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EEXIST") return settle();
		if (code === "ENOTDIR") return 409;
		if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") throw err;
		if (await stat(to).then(() => true, () => false)) return settle();
		// Another file system (nested mount): rename cannot cross it either, and a copy here
		// would be visible half-written. Say so (the file stays untouched); the plugin then
		// copies through the device.
		if (code === "EXDEV") return 501;
		// The time of the move goes onto the file first, so a crash right after the rename
		// leaves no target with the old time.
		const now = new Date();
		await utimes(from, now, now);
		await rename(from, to);
	}
	const now = new Date();
	await utimes(to, now, now);
	// Remove the source only if it is still the file that was moved (belt and braces: the
	// handler already keeps other changes out while a move runs).
	const still = await stat(from).catch(() => null);
	if (still && still.ino === source.ino && still.dev === source.dev) await rm(from, { force: true });
	return 201;
}

async function loadTokens(): Promise<string[]> {
	const raw = process.env.KEYHOLE_TOKENS_FILE
		? await readFile(process.env.KEYHOLE_TOKENS_FILE, "utf8")
		: (process.env.KEYHOLE_TOKENS ?? "");
	const tokens = raw
		.split(/[\s,]+/)
		.map((t) => t.trim())
		.filter(Boolean);
	if (!tokens.length) throw new Error("Set KEYHOLE_TOKENS or KEYHOLE_TOKENS_FILE");
	if (tokens.some((t) => t.length < 32)) throw new Error("Tokens must be at least 32 characters (use: openssl rand -hex 32)");
	return tokens;
}

export async function main(): Promise<void> {
	const config: Config = {
		dataDir: process.env.KEYHOLE_DATA_DIR ?? "./data",
		tokens: await loadTokens(),
		maxUploadBytes: Number(process.env.KEYHOLE_MAX_UPLOAD_MB ?? "512") * 1024 * 1024,
		port: Number(process.env.PORT ?? "8080"),
		host: process.env.HOST ?? "0.0.0.0",
	};
	await mkdir(config.dataDir, { recursive: true });
	const handle = createHandler(config);
	const server = createServer((req, res) => {
		handle(req, res).catch(() => {
			if (!res.headersSent) send(res, 500, "internal error");
			else res.destroy();
		});
	});
	server.requestTimeout = 0; // large uploads on slow mobile connections
	server.listen(config.port, config.host, () => {
		// Never log tokens or request URLs (signed URLs carry signatures).
		process.stdout.write(`keyhole-server listening on ${config.host}:${config.port}, data in ${resolve(config.dataDir)}\n`);
	});
	const stop = () => server.close(() => process.exit(0));
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

if (import.meta.main) {
	main().catch((err: unknown) => {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	});
}
