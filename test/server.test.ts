import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, isValidKey, parseRange } from "../src/server.ts";
import { signKey, verifySignature } from "../src/sign.ts";

const TOKEN = "a".repeat(64);
let server: Server;
let base: string;
let dir: string;

before(async () => {
	dir = await mkdtemp(join(tmpdir(), "keyhole-"));
	const handle = createHandler({ dataDir: dir, tokens: [TOKEN], maxUploadBytes: 1024, port: 0, host: "127.0.0.1" });
	server = createServer((req, res) => void handle(req, res));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("no address");
	base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
	server.close();
	await rm(dir, { recursive: true, force: true });
});

const auth = { Authorization: `Bearer ${TOKEN}` };

test("rejects requests without credentials", async () => {
	assert.equal((await fetch(`${base}/f/2026/11/x.png`)).status, 401);
	assert.equal((await fetch(`${base}/f/2026/11/x.png`, { headers: { Authorization: "Bearer wrong" } })).status, 401);
});

test("health needs no auth", async () => {
	assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("put, get, range, delete", async () => {
	const key = "2026/11/0123456789abcdef-hello.txt";
	const put = await fetch(`${base}/f/${key}`, { method: "PUT", headers: auth, body: "hello world" });
	assert.equal(put.status, 201);
	const get = await fetch(`${base}/f/${key}`, { headers: auth });
	assert.equal(get.status, 200);
	assert.equal(await get.text(), "hello world");
	assert.equal(get.headers.get("x-content-type-options"), "nosniff");
	const part = await fetch(`${base}/f/${key}`, { headers: { ...auth, Range: "bytes=6-" } });
	assert.equal(part.status, 206);
	assert.equal(await part.text(), "world");
	assert.equal((await fetch(`${base}/f/${key}`, { method: "DELETE", headers: auth })).status, 204);
	assert.equal((await fetch(`${base}/f/${key}`, { headers: auth })).status, 404);
});

test("move: renames, never overwrites, needs the token", async () => {
	const from = "2026/11/0123456789abcdef-move.txt";
	const to = "trash/2026-12-11/2026/11/0123456789abcdef-move.txt";
	const enc = (k: string) => k.split("/").map(encodeURIComponent).join("/");
	const move = (key: string, target: string, headers: Record<string, string> = auth) =>
		fetch(`${base}/f/${enc(key)}`, { method: "MOVE", headers: { ...headers, "X-Keyhole-Destination": enc(target) } });
	await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "keep me" });

	assert.equal((await move(from, to, {})).status, 401);
	assert.equal((await move(from, "../escape.txt")).status, 400);
	assert.equal((await move(from, from)).status, 400);
	assert.equal((await move(from, to)).status, 201);
	assert.equal((await fetch(`${base}/f/${from}`, { headers: auth })).status, 404);
	assert.equal(await (await fetch(`${base}/f/${to}`, { headers: auth })).text(), "keep me");
	assert.equal((await move(from, to)).status, 404);

	// Another file at the target is never replaced; both stay as they are.
	await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "other" });
	assert.equal((await move(from, to)).status, 409);
	assert.equal(await (await fetch(`${base}/f/${to}`, { headers: auth })).text(), "keep me");
	assert.equal(await (await fetch(`${base}/f/${from}`, { headers: auth })).text(), "other");
	// A truncated copy at the target is not "the same file" either.
	await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "keep" });
	assert.equal((await move(from, to)).status, 409);
	// Even the same bytes at the target: nothing is merged, both stay (the caller picks another target).
	await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "keep me" });
	assert.equal((await move(from, to)).status, 409);
	assert.equal(await (await fetch(`${base}/f/${from}`, { headers: auth })).text(), "keep me");
	assert.equal(await (await fetch(`${base}/f/${to}`, { headers: auth })).text(), "keep me");
	await fetch(`${base}/f/${from}`, { method: "DELETE", headers: auth });
	// A folder at the target, or a file where a folder would have to be: 409.
	await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "x" });
	assert.equal((await move(from, "trash/2026-12-11")).status, 409);
	assert.equal((await move(from, `${to}/below`)).status, 409);
	await fetch(`${base}/f/${from}`, { method: "DELETE", headers: auth });

	// A moved file gets the time of the move, not the time of its upload.
	const listed = (await (await fetch(`${base}/f/?list=1&prefix=trash/`, { headers: auth })).json()) as { key: string; lastModified: number }[];
	assert.ok((listed.find((f) => f.key === to)?.lastModified ?? 0) > Date.now() - 60_000);

	// Two opposite moves of identical files at the same moment never lose both.
	const a = "2026/11/1111111111111111-race.txt";
	const b = "trash/2026-12-11/2026/11/1111111111111111-race.txt";
	for (let i = 0; i < 10; i++) {
		await fetch(`${base}/f/${a}`, { method: "PUT", headers: auth, body: "same" });
		await fetch(`${base}/f/${b}`, { method: "PUT", headers: auth, body: "same" });
		await Promise.all([move(a, b), move(b, a)]);
		const left = await Promise.all([a, b].map(async (k) => (await fetch(`${base}/f/${k}`, { headers: auth })).status));
		assert.ok(left.includes(200), `round ${i}: both copies gone`);
		await Promise.all([a, b].map((k) => fetch(`${base}/f/${k}`, { method: "DELETE", headers: auth })));
	}

	// And back again (restoring from the trash).
	await fetch(`${base}/f/${from}`, { method: "DELETE", headers: auth });
	assert.equal((await move(to, from)).status, 201);
	assert.equal(await (await fetch(`${base}/f/${from}`, { headers: auth })).text(), "keep me");
});

test("signed URLs allow GET only, and expire", async () => {
	const key = "a/b.mp4";
	await fetch(`${base}/f/${key}`, { method: "PUT", headers: auth, body: "video" });
	const exp = Math.floor(Date.now() / 1000) + 60;
	const sig = signKey(TOKEN, "GET", key, exp);
	assert.equal((await fetch(`${base}/f/${key}?ke=${exp}&ks=${sig}`)).status, 200);
	assert.equal((await fetch(`${base}/f/${key}?ke=${exp}&ks=${sig}`, { method: "PUT", body: "x" })).status, 401);
	assert.equal((await fetch(`${base}/f/other.mp4?ke=${exp}&ks=${sig}`)).status, 401);
	const old = Math.floor(Date.now() / 1000) - 1;
	assert.equal((await fetch(`${base}/f/${key}?ke=${old}&ks=${signKey(TOKEN, "GET", key, old)}`)).status, 401);
});

test("rejects oversized uploads and path traversal", async () => {
	assert.equal((await fetch(`${base}/f/big.bin`, { method: "PUT", headers: auth, body: "x".repeat(2048) })).status, 413);
	assert.equal((await fetch(`${base}/f/..%2Fetc%2Fpasswd`, { headers: auth })).status, 400);
	assert.equal((await fetch(`${base}/f/.hidden`, { headers: auth })).status, 400);
});

test("key validation", () => {
	assert.ok(isValidKey("2026/11/abc-def.png"));
	for (const bad of ["", "../x", "a//b", ".x", "a/../b", "a/b/", "a b"]) assert.ok(!isValidKey(bad), bad);
});

test("range parsing", () => {
	assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
	assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
	assert.deepEqual(parseRange("bytes=95-200", 100), { start: 95, end: 99 });
	assert.equal(parseRange("bytes=100-", 100), "invalid");
	assert.equal(parseRange(undefined, 100), null);
});

test("signature verification refuses far-future expiry", () => {
	const now = 1_000_000;
	const exp = now + 30 * 24 * 3600;
	assert.equal(verifySignature([TOKEN], "GET", "k.png", exp, signKey(TOKEN, "GET", "k.png", exp), now), false);
});

test("lists files for the bearer token only", async () => {
	await fetch(`${base}/f/list/a/one.txt`, { method: "PUT", headers: auth, body: "1" });
	await fetch(`${base}/f/list/b/two.txt`, { method: "PUT", headers: auth, body: "22" });
	assert.equal((await fetch(`${base}/f/?list=1`)).status, 401);
	const res = await fetch(`${base}/f/?list=1&prefix=list/`, { headers: auth });
	assert.equal(res.status, 200);
	const files = (await res.json()) as { key: string; size: number }[];
	assert.deepEqual(files.map((f) => `${f.key}:${f.size}`).sort(), ["list/a/one.txt:1", "list/b/two.txt:2"]);
});

// The plugin (dbraendle/obsidian-keyhole, src/storage/keyhole-sign.ts) checks the same vector.
test("signature matches the fixed vector shared with the plugin", () => {
	assert.equal(signKey("t".repeat(64), "GET", "2026/11/a-b.mp4", 1_800_000_000), "ee4eae0625e36cfcb6c0ccb6b4440aa4cd0291a0add370a35217717eaf02d0d9");
});

test("move finishes a move left half-done by a crash (two hard links)", async () => {
	const { move } = await import("../src/server.ts");
	const { link, writeFile, readFile: read, mkdir } = await import("node:fs/promises");
	const from = join(dir, "2026", "11", "2222222222222222-crash.txt");
	const to = join(dir, "trash", "2026-12-11", "crash.txt");
	await mkdir(join(dir, "2026", "11"), { recursive: true });
	await mkdir(join(dir, "trash", "2026-12-11"), { recursive: true });
	await writeFile(from, "half moved");
	await link(from, to);
	const { utimes, stat: statOf } = await import("node:fs/promises");
	await utimes(to, new Date(2001, 0, 1), new Date(2001, 0, 1));
	assert.equal(await move(from, to), 204);
	assert.equal(await read(to, "utf8"), "half moved");
	assert.ok((await statOf(to)).mtimeMs > Date.now() - 60_000, "finished move gets the time of the move");
	await assert.rejects(read(from, "utf8"));
});

test("an upload racing a move is never lost", async () => {
	const enc = (k: string) => k.split("/").map(encodeURIComponent).join("/");
	const from = "2026/11/3333333333333333-busy.txt";
	for (let i = 0; i < 20; i++) {
		const to = `trash/2026-12-11.${(i % 9) + 1}/${from}-${i}`;
		await fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: "old" });
		const [moved, put] = await Promise.all([
			fetch(`${base}/f/${enc(from)}`, { method: "MOVE", headers: { ...auth, "X-Keyhole-Destination": enc(to) } }),
			fetch(`${base}/f/${from}`, { method: "PUT", headers: auth, body: `new ${i}` }),
		]);
		assert.equal(put.status, 201);
		assert.ok([201, 204].includes(moved.status));
		// Whatever the order, the new upload is never removed by the move.
		const at = await (await fetch(`${base}/f/${from}`, { headers: auth })).text();
		const trashed = await (await fetch(`${base}/f/${enc(to)}`, { headers: auth })).text();
		assert.ok([at, trashed].includes(`new ${i}`), `round ${i}: upload lost`);
	}
});

test("listing: a symbolic link out of the data folder lists nothing; an unreadable folder is an error", async () => {
	const { symlink, mkdtemp: tmp, writeFile, mkdir, chmod } = await import("node:fs/promises");
	const outside = await tmp(join(tmpdir(), "keyhole-outside-"));
	await writeFile(join(outside, "secret.txt"), "x");
	await symlink(outside, join(dir, "linked"));
	const viaLink = await fetch(`${base}/f/?list=1&prefix=linked/`, { headers: auth });
	assert.equal(viaLink.status, 200);
	assert.deepEqual(await viaLink.json(), []);
	await rm(outside, { recursive: true, force: true });
	await rm(join(dir, "linked"), { force: true });

	if (process.getuid?.() !== 0) {
		await mkdir(join(dir, "locked", "inner"), { recursive: true });
		await chmod(join(dir, "locked"), 0o000);
		const locked = await fetch(`${base}/f/?list=1&prefix=locked/inner/`, { headers: auth });
		await chmod(join(dir, "locked"), 0o755);
		assert.notEqual(locked.status, 200, "an unreadable folder must not look empty");
		await rm(join(dir, "locked"), { recursive: true, force: true });
	}
});

test("listing works when the data folder itself is a symbolic link", async () => {
	const { symlink, mkdtemp: tmp, writeFile, mkdir } = await import("node:fs/promises");
	const real = await tmp(join(tmpdir(), "keyhole-real-"));
	const linked = `${real}-link`;
	await symlink(real, linked);
	await mkdir(join(real, "2026", "11"), { recursive: true });
	await writeFile(join(real, "2026", "11", "0123456789abcdef-a.txt"), "a");
	const handle = createHandler({ dataDir: linked, tokens: [TOKEN], maxUploadBytes: 1024, port: 0, host: "127.0.0.1" });
	const srv = createServer((req, res) => void handle(req, res));
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const addr = srv.address();
	if (!addr || typeof addr === "string") throw new Error("no address");
	const listed = (await (await fetch(`http://127.0.0.1:${addr.port}/f/?list=1`, { headers: auth })).json()) as { key: string }[];
	srv.close();
	await rm(linked, { force: true });
	await rm(real, { recursive: true, force: true });
	assert.deepEqual(listed.map((f) => f.key), ["2026/11/0123456789abcdef-a.txt"]);
});
