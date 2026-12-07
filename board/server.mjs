// The board: an infinite canvas per project, for sketching a film before and
// while it is written. Notes, scene ideas, the project's assets and scenes
// that play (compiled to WebAssembly, see build.mjs), with arrows between
// them. Claude reads and changes it over MCP (mcp.mjs), people in a browser.
//
//   node board/server.mjs [projects directory | one project] [--port 4400] [--host 127.0.0.1]
//
// --host names the address to listen on: this machine only unless told
// otherwise (0.0.0.0 for every interface).
//
// A project's board is its board.json; files dropped onto it go to board/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, build, mix, thumb, probe, projectPackage, sceneSource, writeSceneSource } from './build.mjs';
import { createMcp } from './mcp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, def) => {
	const i = args.indexOf(name);
	return i < 0 ? def : args.splice(i, 2)[1];
};
const PORT = parseInt(flag('--port', process.env.BOARD_PORT ?? '4400'));
const HOST = flag('--host', process.env.BOARD_HOST ?? '127.0.0.1');
let PROJECTS = path.resolve(args[0] ?? path.join(ROOT, 'projects'));
let DEFAULT = null;
const isProject = (dir) => fs.existsSync(path.join(dir, 'board.json')) || (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.odin')));
if (args[0] && isProject(PROJECTS)) {
	DEFAULT = path.basename(PROJECTS);
	PROJECTS = path.dirname(PROJECTS);
}
fs.mkdirSync(PROJECTS, { recursive: true });
// The names this server answers to: its own addresses, never a name a page elsewhere could give it.
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const OPEN = HOST === '0.0.0.0' || HOST === '::';
const mine = Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal).map((a) => (a.family === 'IPv6' ? `[${a.address}]` : a.address));
const NAMES = new Set([...LOCAL, ...(OPEN ? mine : [HOST])]);
const PUBLIC = OPEN ? (mine.find((a) => !a.startsWith('[')) ?? 'localhost') : LOCAL.includes(HOST) ? 'localhost' : HOST;
const URL_BASE = `http://${PUBLIC}:${PORT}`;

// ---------------------------------------------------------------- boards

const KINDS = {
	image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif'],
	video: ['mp4', 'mov', 'webm', 'mkv', 'm4v'],
	audio: ['wav', 'mp3', 'ogg', 'flac', 'm4a', 'aac', 'opus'],
	font: ['ttf', 'otf', 'woff', 'woff2'],
};
export const kindOf = (file) => {
	const ext = path.extname(file).slice(1).toLowerCase();
	for (const [kind, list] of Object.entries(KINDS)) if (list.includes(ext)) return kind;
	return null;
};
const newId = () => crypto.randomBytes(4).toString('hex');

class Board {
	constructor(name) {
		this.name = name;
		this.dir = path.join(PROJECTS, name);
		this.file = path.join(this.dir, 'board.json');
		this.items = new Map();
		this.rev = 0;
		this.clients = new Set();
		this.presence = { selection: [], view: null };
		this.pending = null; // a `show` nobody was there to see
		this.written = '';
		this.load();
		this.watch();
	}
	load() {
		try {
			const text = fs.readFileSync(this.file, 'utf8');
			if (text === this.written) return false;
			const data = JSON.parse(text);
			this.items = new Map((data.items ?? []).map((it) => [it.id, it]));
			this.written = text;
			return true;
		} catch {
			return false;
		}
	}
	save() {
		clearTimeout(this.saving);
		this.saving = setTimeout(() => {
			const text = JSON.stringify({ version: 1, items: [...this.items.values()] }, null, '\t') + '\n';
			if (text === this.written) return;
			this.written = text;
			fs.writeFileSync(this.file + '.tmp', text);
			fs.renameSync(this.file + '.tmp', this.file);
		}, 250);
	}
	// An op is { id, patch }: patch's fields replace the item's (null takes one away); a null patch removes the item.
	apply(ops, origin) {
		const done = [];
		for (const op of ops) {
			if (!op || typeof op.id !== 'string') continue;
			if (op.patch === null) {
				if (this.items.delete(op.id)) done.push(op);
				continue;
			}
			const cur = this.items.get(op.id);
			if (!cur && !op.patch.type) continue;
			const next = { ...cur, ...op.patch, id: op.id };
			for (const k of Object.keys(next)) if (next[k] === null) delete next[k]; // null takes a field away
			this.items.set(op.id, next);
			done.push(op);
		}
		if (!done.length) return;
		this.rev++;
		this.save();
		this.send('ops', { ops: done, origin, rev: this.rev });
	}
	send(event, data) {
		const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const c of this.clients) c.res.write(text);
	}
	watch() {
		let timer = null;
		let code = false;
		try {
			this.watcher = fs.watch(this.dir, { recursive: true }, (_, file) => {
				if (!file || file.startsWith('.effects') || file.endsWith('.tmp')) return;
				if (file === 'board.json') {
					// changed by something else (git, an editor): take it over
					setTimeout(() => {
						if (this.load()) {
							this.rev++;
							this.send('reset', { items: [...this.items.values()], rev: this.rev });
						}
					}, 400);
					return;
				}
				if (file.endsWith('.odin') || file === 'timing.json') code = true;
				clearTimeout(timer);
				timer = setTimeout(() => {
					this.send('files', { code });
					code = false;
				}, 200);
			});
			this.watcher.on('error', () => {});
		} catch {}
	}
	path(rel) {
		const abs = path.resolve(this.dir, rel);
		return abs === this.dir || abs.startsWith(this.dir + path.sep) ? abs : null;
	}
	assets() {
		const out = [];
		const walk = (dir, rel, depth) => {
			let names;
			try {
				names = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const e of names) {
				if (e.name.startsWith('.') || e.name === 'node_modules') continue;
				const r = rel ? rel + '/' + e.name : e.name;
				const abs = path.join(dir, e.name);
				let st;
				try {
					st = fs.statSync(abs);
				} catch {
					continue;
				}
				if (st.isDirectory()) {
					if (depth < 6) walk(abs, r, depth + 1);
				} else if (kindOf(e.name)) {
					out.push({ path: r, kind: kindOf(e.name), size: st.size, mtime: Math.round(st.mtimeMs) });
				}
			}
		};
		walk(this.dir, '', 0);
		// what the CLI rendered: stills and films
		for (const sub of ['.effects/stills', '.effects']) {
			let names = [];
			try {
				names = fs.readdirSync(path.join(this.dir, sub));
			} catch {}
			for (const f of names) {
				const k = kindOf(f);
				if (k !== 'image' && k !== 'video') continue;
				const st = fs.statSync(path.join(this.dir, sub, f));
				out.push({ path: sub + '/' + f, kind: k, size: st.size, mtime: Math.round(st.mtimeMs), render: true });
			}
		}
		return out;
	}
}

const boards = new Map();
const validName = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
function board(name) {
	if (!validName(name)) return null;
	if (!boards.has(name)) {
		if (!fs.existsSync(path.join(PROJECTS, name))) return null;
		boards.set(name, new Board(name));
	}
	return boards.get(name);
}
function projects() {
	return fs
		.readdirSync(PROJECTS, { withFileTypes: true })
		.filter((e) => e.isDirectory() && validName(e.name))
		.map((e) => {
			const dir = path.join(PROJECTS, e.name);
			const b = boards.get(e.name);
			let items = b?.items.size;
			if (items === undefined) {
				try {
					items = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8')).items.length;
				} catch {
					items = 0;
				}
			}
			return { name: e.name, code: !!projectPackage(dir), items, open: b?.clients.size ?? 0 };
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}
function createProject(name) {
	if (!validName(name)) throw new Error('A project name is letters, digits, dots, dashes and underscores.');
	fs.mkdirSync(path.join(PROJECTS, name), { recursive: true });
	return board(name);
}
function openBrowser(url) {
	try {
		const p = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
		p.on('error', () => {});
		p.unref();
		return true;
	} catch {
		return false;
	}
}

// Runs render.mjs in a process of its own: drawing can take seconds and a
// module that traps should not take the server with it.
function renderer(job) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, [path.join(HERE, 'render.mjs'), JSON.stringify(job)], { stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		p.stdout.on('data', (d) => (out += d));
		p.stderr.on('data', (d) => (err += d));
		const timer = setTimeout(() => p.kill(), 120000);
		p.on('close', () => {
			clearTimeout(timer);
			try {
				resolve(JSON.parse(out.trim().split('\n').pop()));
			} catch {
				resolve({ error: (err || out || 'the renderer stopped').trim().slice(0, 2000) });
			}
		});
	});
}
const infos = new Map(); // build hash -> info
async function projectInfo(b) {
	const r = await build(b.dir);
	if (!r.ok) return { ok: false, log: r.log };
	if (!infos.has(r.hash)) infos.set(r.hash, await renderer({ op: 'info', wasm: r.wasm, dir: b.dir, root: ROOT }));
	return { ok: true, ...infos.get(r.hash) };
}

const mcp = createMcp({
	board,
	projects,
	createProject,
	projectInfo,
	renderer,
	build,
	probe,
	openBrowser,
	newId,
	kindOf,
	url: URL_BASE,
	root: ROOT,
	defaultProject: () => DEFAULT ?? (projects().length === 1 ? projects()[0].name : null),
});

// ---------------------------------------------------------------- http

const MIME = {
	html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
	json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
	webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
	mkv: 'video/x-matroska', wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
	opus: 'audio/ogg', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};
const json = (res, code, data) => {
	res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
	res.end(JSON.stringify(data));
};
const body = (req, limit = 256 << 20) =>
	new Promise((resolve, reject) => {
		const chunks = [];
		let n = 0;
		req.on('data', (c) => {
			n += c.length;
			if (n > limit) {
				reject(new Error('too large'));
				req.destroy();
			} else chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});

function sendFile(req, res, file, cache = 'no-cache') {
	let st;
	try {
		st = fs.statSync(file);
		if (!st.isFile()) throw 0;
	} catch {
		res.writeHead(404).end('not found');
		return;
	}
	const type = MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';
	const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
	const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache, etag };
	if (req.headers['if-none-match'] === etag) {
		res.writeHead(304, head).end();
		return;
	}
	const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
	if (range && (range[1] || range[2])) {
		let start = range[1] ? parseInt(range[1]) : st.size - parseInt(range[2]);
		let end = range[1] && range[2] ? parseInt(range[2]) : st.size - 1;
		start = Math.max(0, start);
		end = Math.min(end, st.size - 1);
		if (start > end) {
			res.writeHead(416, { 'content-range': `bytes */${st.size}` }).end();
			return;
		}
		res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
		fs.createReadStream(file, { start, end }).pipe(res);
		return;
	}
	res.writeHead(200, { ...head, 'content-length': st.size });
	if (req.method === 'HEAD') res.end();
	else fs.createReadStream(file).pipe(res);
}

const STATIC = [
	['/web/', path.join(HERE, 'web')],
	['/canvaskit/', path.join(HERE, 'node_modules/canvaskit-wasm/bin')],
	['/fx/assets/', path.join(ROOT, 'assets')],
];

async function route(req, res) {
	const url = new URL(req.url, URL_BASE);
	const p = decodeURIComponent(url.pathname);
	const q = url.searchParams;

	// Only this machine's pages may talk to the board: it compiles code and writes files.
	const host = (req.headers.host ?? '').replace(/:\d+$/, '');
	if (!NAMES.has(host)) return void res.writeHead(403).end('forbidden');
	const origin = req.headers.origin;
	if (origin && !NAMES.has(origin.replace(/^https?:\/\//, '').replace(/:\d+$/, ''))) return void res.writeHead(403).end('forbidden');

	if (p === '/mcp') {
		if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
		let msg;
		try {
			msg = JSON.parse((await body(req, 32 << 20)).toString('utf8'));
		} catch {
			return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
		}
		const out = Array.isArray(msg) ? (await Promise.all(msg.map((m) => mcp.handle(m)))).filter(Boolean) : await mcp.handle(msg);
		if (!out || (Array.isArray(out) && !out.length)) return void res.writeHead(202).end();
		return json(res, 200, out);
	}

	if (p === '/' || p === '/index.html') return sendFile(req, res, path.join(HERE, 'web/index.html'));
	if (p === '/sk.js') return sendFile(req, res, path.join(ROOT, 'shim/sk.js'));
	for (const [prefix, dir] of STATIC) {
		if (!p.startsWith(prefix)) continue;
		const file = path.resolve(dir, p.slice(prefix.length));
		if (!file.startsWith(dir + path.sep)) return void res.writeHead(403).end();
		return sendFile(req, res, file, prefix === '/web/' ? 'no-cache' : 'max-age=86400');
	}

	if (p === '/api/ping') return json(res, 200, { app: 'effects-board', root: PROJECTS, pid: process.pid });
	if (p === '/api/projects') {
		if (req.method === 'POST') {
			try {
				const { name } = JSON.parse((await body(req)).toString('utf8'));
				createProject(name);
			} catch (e) {
				return json(res, 400, { error: e.message });
			}
		}
		return json(res, 200, { projects: projects(), default: DEFAULT, root: PROJECTS });
	}

	const b = board(q.get('project'));
	if (!b) return json(res, 404, { error: 'no such project' });

	if (p === '/api/board') return json(res, 200, { items: [...b.items.values()], rev: b.rev, package: projectPackage(b.dir) });
	if (p === '/api/events') {
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
		const client = { res, id: q.get('client') };
		b.clients.add(client);
		res.write(`event: hello\ndata: ${JSON.stringify({ rev: b.rev, show: b.pending })}\n\n`);
		b.pending = null;
		const beat = setInterval(() => res.write(': \n\n'), 20000);
		req.on('close', () => {
			clearInterval(beat);
			b.clients.delete(client);
		});
		return;
	}
	if (p === '/api/ops' && req.method === 'POST') {
		const { ops, client } = JSON.parse((await body(req, 32 << 20)).toString('utf8'));
		b.apply(ops ?? [], client ?? 'browser');
		return json(res, 200, { rev: b.rev });
	}
	if (p === '/api/presence' && req.method === 'POST') {
		const { selection, view } = JSON.parse((await body(req)).toString('utf8'));
		b.presence = { selection: Array.isArray(selection) ? selection : [], view: view ?? null };
		return json(res, 200, {});
	}
	if (p === '/api/assets') return json(res, 200, { assets: b.assets() });
	if (p === '/api/wasm') {
		// a sketch (item=<id>), or the project itself
		const id = q.get('item');
		let code = null;
		if (id) {
			const it = b.items.get(id);
			if (!it || typeof it.code !== 'string' || !it.code.trim()) return json(res, 404, { error: 'this card has no code' });
			code = it.code;
		}
		const r = await build(b.dir, code);
		if (q.has('check')) return json(res, 200, { ok: r.ok, hash: r.hash, mode: r.mode, log: r.log });
		if (!r.ok) return json(res, 422, { log: r.log, hash: r.hash, mode: r.mode });
		res.setHeader('x-build', r.hash);
		res.setHeader('x-mode', r.mode);
		return sendFile(req, res, r.wasm, 'no-store');
	}
	if (p === '/api/mix') {
		// the film's sound, mixed as the renderer mixes it. 204 when the browser
		// has this one already (have=<hash>) or the film has none (x-mix: none).
		const media = b.assets().filter((a) => !a.render && (a.kind === 'audio' || a.kind === 'video')).map((a) => `${a.path}:${a.size}:${a.mtime}`);
		const r = await mix(b.dir, media);
		if (!r.ok && r.why !== 'none') return json(res, 422, { why: r.why, log: r.log });
		res.setHeader('x-mix', r.ok ? r.hash : 'none');
		if (!r.ok || q.get('have') === r.hash) return void res.writeHead(204).end();
		return sendFile(req, res, r.file, 'no-store');
	}
	if (p === '/api/source') {
		// the procedure that draws one of the project's scenes: read, or written back to its file
		const scene = q.get('scene') ?? '';
		if (req.method === 'POST') {
			const { was, code } = JSON.parse((await body(req, 4 << 20)).toString('utf8'));
			if (typeof was !== 'string' || typeof code !== 'string' || !code.trim()) return json(res, 400, { error: 'nothing to write' });
			const r = writeSceneSource(b.dir, scene, was, code);
			return json(res, r.error ? 409 : 200, r);
		}
		return json(res, 200, sceneSource(b.dir, scene) ?? { error: 'not found' });
	}
	if (p === '/file') {
		const file = b.path(q.get('path') ?? '');
		if (!file) return void res.writeHead(403).end();
		return sendFile(req, res, file);
	}
	if (p === '/thumb') {
		const rel = q.get('path') ?? '';
		const file = b.path(rel);
		const kind = kindOf(rel);
		if (!file || !kind) return void res.writeHead(404).end();
		if (kind === 'image') return sendFile(req, res, file);
		const t = kind === 'video' || kind === 'audio' ? await thumb(b.dir, rel, kind).catch(() => null) : null;
		if (!t) return void res.writeHead(404).end();
		return sendFile(req, res, t, 'max-age=3600');
	}
	if (p === '/api/upload' && req.method === 'POST') {
		// files dropped or pasted onto the board
		const raw = path.basename(q.get('name') ?? 'file').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'file';
		if (!kindOf(raw)) return json(res, 400, { error: 'not a picture, video, sound or font' });
		const data = await body(req);
		const dir = path.join(b.dir, 'board');
		fs.mkdirSync(dir, { recursive: true });
		let name = raw;
		for (let i = 2; fs.existsSync(path.join(dir, name)); i++) {
			if (fs.statSync(path.join(dir, name)).size === data.length && fs.readFileSync(path.join(dir, name)).equals(data)) break;
			name = raw.replace(/(\.[^.]+)?$/, `-${i}$1`);
		}
		fs.writeFileSync(path.join(dir, name), data);
		return json(res, 200, { path: 'board/' + name, kind: kindOf(name) });
	}
	res.writeHead(404).end('not found');
}

const server = http.createServer((req, res) => {
	route(req, res).catch((e) => {
		console.error(e);
		if (!res.headersSent) json(res, 500, { error: String(e.message ?? e) });
		else res.end();
	});
});
server.on('error', (e) => {
	console.error(e.code === 'EADDRINUSE' ? `port ${PORT} is taken (another board? try --port)` : e.message);
	process.exit(1);
});
server.listen(PORT, HOST, () => {
	console.log(`board  ${URL_BASE}${DEFAULT ? '/#' + DEFAULT : ''}`);
	console.log(`mcp    ${URL_BASE}/mcp`);
	console.log(`boards ${PROJECTS}`);
	if (!LOCAL.includes(HOST)) console.log(`open to ${OPEN ? 'every network this machine is on' : HOST}: whoever reaches it can change these projects' boards and compile code`);
});
