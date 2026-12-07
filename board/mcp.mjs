// The board's MCP server: the tools Claude reads and changes a board with.
// server.mjs answers them at POST /mcp (streamable HTTP, one JSON answer per
// request); `node board/mcp.mjs` is the same server over stdio, for clients
// that start their servers as a command (it starts the board if it is not
// running, see the end of this file).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const COLORS = ['none', 'clay', 'gold', 'teal', 'violet', 'rose'];

const INSTRUCTIONS = `The board is an infinite canvas in the user's browser, one per effects project (a directory of Odin files that draw a video with the fx library). Use it to think with the user about a film: put ideas on it as notes and scene cards, lay out the project's assets, and show scenes that actually play.

A scene card with \`code\` is a sketch: one Odin file with a \`proc(s: fx.Shot)\`, compiled to WebAssembly and played in the card. Give it the project's own \`package\` name and it is compiled together with the project's files, so their helpers, colors and fonts are in scope and the film's master and overlay are drawn over it; any other package name compiles it alone. A scene card with \`scene\` plays a scene of the project as its code stands (it reloads when the files change). A scene card with neither is an idea waiting for code.

After adding or changing a sketch, look at it with \`render\` before telling the user it is there. \`read\` tells you what the user has selected: when they say "this" or "these", that is what they mean. \`show\` moves their view.`;

const item = {
	type: 'object',
	properties: {
		type: { type: 'string', enum: ['note', 'scene', 'asset', 'frame', 'link'], description: 'note: text. scene: an idea, a sketch (code) or a scene of the project (scene). asset: a file of the project. frame: a titled region around cards. link: an arrow between two cards.' },
		id: { type: 'string', description: 'Optional id of your choosing (letters, digits, dashes), so links in the same call can name it.' },
		title: { type: 'string', description: 'scene, frame: the title.' },
		text: { type: 'string', description: 'note: its text (# heading, - list, **bold**, `code` are drawn). scene: what happens in it, in a sentence or two.' },
		color: { type: 'string', enum: COLORS, description: 'note: a tint.' },
		code: { type: 'string', description: 'scene: a whole Odin file containing a `name :: proc(s: fx.Shot)`, starting with `package <name>` and `import fx "effects:fx"`. The stage is 1920×1080 unless the project says otherwise. s.lt runs from 0 to dur, s.p from 0 to 1.' },
		scene: { type: 'string', description: "scene: the name of one of the project's scenes to play instead of code, or \"*\" for the whole film." },
		dur: { type: 'number', description: 'scene with code: its length in seconds (default 3).' },
		start: { type: 'number', description: 'scene with code inside a project: the video time it would start at, for code that follows the music (default 0).' },
		path: { type: 'string', description: "asset: the file's path relative to the project, as `assets` lists it." },
		from: { type: 'string', description: 'link: id of the card it starts at.' },
		to: { type: 'string', description: 'link: id of the card it points to.' },
		label: { type: 'string', description: 'link: a word or two on the arrow.' },
		x: { type: 'number', description: 'Left edge in board units (1 unit = 1 px at 100%). Leave x and y out to have it placed.' },
		y: { type: 'number' },
		w: { type: 'number', description: 'Width (note 260, scene 400, asset 320 by default). Heights follow from the content, except for frames.' },
		h: { type: 'number', description: 'frame: its height.' },
	},
	required: ['type'],
};
const project = { type: 'string', description: 'The project (a directory name). May be left out when there is only one, or the board was started on one.' };

const TOOLS = [
	{
		name: 'projects',
		description: "Lists the projects that have or can have a board, with the board's address. Pass `create` to make a new, empty project for a film that does not exist yet.",
		inputSchema: { type: 'object', properties: { create: { type: 'string', description: 'Name of a project to create.' } } },
	},
	{
		name: 'read',
		description: "Reads a board: every card with its position, the links between them, what the user has selected and is looking at, and the project's scenes. Sketch code is left out unless `code` is true or `ids` names the cards.",
		inputSchema: { type: 'object', properties: { project, ids: { type: 'array', items: { type: 'string' }, description: 'Only these cards, in full.' }, code: { type: 'boolean', description: 'Include the code of every sketch.' } } },
	},
	{
		name: 'add',
		description: 'Adds cards and links to a board and moves the user\'s view to them. Cards without x and y are placed in one row, left to right in the order given, below what is there (or next to `near`): the scenes of a film read as a strip. `frame` draws a titled region around everything added. Sketches are compiled; the answer says whether each one built.',
		inputSchema: {
			type: 'object',
			properties: {
				project,
				items: { type: 'array', items: item, minItems: 1 },
				frame: { type: 'string', description: 'Title of a frame to put around the added cards.' },
				near: { type: 'string', description: 'Id of a card to place the new ones to the right of.' },
				show: { type: 'boolean', description: 'Move the view to what was added (default true).' },
			},
			required: ['items'],
		},
	},
	{
		name: 'update',
		description: "Changes cards: any of an item's fields, by id. Use it to rewrite a sketch's code, move or resize a card, retitle a frame. Sketches are compiled again; the answer says whether each one built.",
		inputSchema: {
			type: 'object',
			properties: { project, items: { type: 'array', minItems: 1, items: { ...item, required: ['id'], properties: { ...item.properties, id: { type: 'string', description: 'The card to change.' } } } } },
			required: ['items'],
		},
	},
	{
		name: 'remove',
		description: 'Removes cards (and the links attached to them) or links, by id.',
		inputSchema: { type: 'object', properties: { project, ids: { type: 'array', items: { type: 'string' }, minItems: 1 } }, required: ['ids'] },
	},
	{
		name: 'show',
		description: "Moves the user's view to the given cards (all of the board without ids) and marks them for a moment. Opens the board in their browser when it is not open anywhere.",
		inputSchema: { type: 'object', properties: { project, ids: { type: 'array', items: { type: 'string' } }, play: { type: 'boolean', description: 'Start playing the scene cards among them.' } } },
	},
	{
		name: 'render',
		description: "Draws frames of a scene and returns them as a picture, so you can see what it looks like: one frame, or a sheet of several with their times. Give a scene card's `id`, or `scene` (a name from the project, \"*\" or nothing for the whole film). Drawn on the CPU: frames full of shaders take seconds each.",
		inputSchema: {
			type: 'object',
			properties: {
				project,
				id: { type: 'string', description: 'A scene card.' },
				scene: { type: 'string', description: "A scene of the project, by name." },
				times: { type: 'array', items: { type: 'number' }, maxItems: 12, description: 'Seconds since the scene started. Default: `count` moments spread over it.' },
				count: { type: 'integer', minimum: 1, maximum: 12, description: 'How many frames when `times` is not given (default 4).' },
			},
		},
	},
	{
		name: 'assets',
		description: "Lists the project's pictures, videos, sounds and fonts (and what the CLI has rendered so far), with sizes and lengths, so they can be put on the board as asset cards or used in code.",
		inputSchema: { type: 'object', properties: { project, kind: { type: 'string', enum: ['image', 'video', 'audio', 'font'] } } },
	},
];

export function createMcp(app) {
	const text = (s) => ({ content: [{ type: 'text', text: s }] });
	const fail = (s) => ({ content: [{ type: 'text', text: s }], isError: true });
	const round = (n) => Math.round(n);

	function pick(name) {
		const n = name ?? app.defaultProject();
		if (!n) throw new Error(`Which project? There are: ${app.projects().map((p) => p.name).join(', ') || 'none yet (create one with `projects`)'}.`);
		const b = app.board(n);
		if (!b) throw new Error(`There is no project called ${n}. There are: ${app.projects().map((p) => p.name).join(', ')}.`);
		return b;
	}
	const address = (b) => `${app.url}/#${b.name}`;

	// ---- sizes, for placing: the browser lays cards out, this only estimates
	const lines = (s, w) => String(s ?? '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil((l.length * 8.2) / Math.max(60, w - 28))), 0);
	function size(it) {
		const w = it.w ?? { note: 260, scene: 400, asset: 320, frame: 600 }[it.type] ?? 0;
		if (it.type === 'frame') return { w, h: it.h ?? 400 };
		if (it.type === 'note') return { w, h: 30 + 23 * lines(it.text, w) };
		if (it.type === 'scene') return { w, h: 40 + (w * 9) / 16 + (it.text ? 16 + 21 * lines(it.text, w) : 0) };
		if (it.type === 'asset') return { w, h: it.kind === 'audio' ? 110 : (w * (it.ar ? 1 / it.ar : 9 / 16)) + 26 };
		return { w: 0, h: 0 };
	}
	const cards = (b) => [...b.items.values()].filter((it) => it.type !== 'link');
	function bounds(list) {
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		for (const it of list) {
			const s = size(it);
			x0 = Math.min(x0, it.x), y0 = Math.min(y0, it.y), x1 = Math.max(x1, it.x + s.w), y1 = Math.max(y1, it.y + s.h);
		}
		return list.length ? { x0, y0, x1, y1 } : null;
	}

	async function compileNote(b, it) {
		if (it.type !== 'scene' || it.scene || !it.code?.trim()) return null;
		const r = await app.build(b.dir, it.code);
		return r.ok ? `${it.id}: built${r.mode === 'inside' ? ' inside the project' : ''}` : `${it.id}: DID NOT BUILD\n${r.log.trim().split('\n').slice(0, 30).join('\n')}`;
	}

	function clean(raw, b, known) {
		const it = {};
		for (const k of ['type', 'title', 'text', 'color', 'code', 'scene', 'path', 'from', 'to', 'label']) if (typeof raw[k] === 'string') it[k] = raw[k];
		for (const k of ['dur', 'start', 'x', 'y', 'w', 'h']) if (Number.isFinite(raw[k])) it[k] = raw[k];
		if (it.color && !COLORS.includes(it.color)) throw new Error(`color is one of ${COLORS.join(', ')}`);
		if (it.type === 'asset' || (known?.type === 'asset' && it.path)) {
			const file = it.path && b.path(it.path);
			if (!file || !fs.existsSync(file)) throw new Error(`There is no file ${it.path} in ${b.name}: see \`assets\`.`);
			it.kind = app.kindOf(it.path) ?? 'file';
		}
		return it;
	}

	const tools = {
		async projects({ create }) {
			if (create) app.createProject(create);
			const list = app.projects();
			if (!list.length) return text('No projects yet. Create one with { "create": "name" }.');
			return text(
				list.map((p) => `${p.name}  ${p.items} cards · ${p.code ? 'has code' : 'no code yet'}${p.open ? ' · open in a browser' : ''}  ${app.url}/#${p.name}`).join('\n'),
			);
		},

		async read({ project: name, ids, code }) {
			const b = pick(name);
			const want = ids ? new Set(ids) : null;
			const out = { project: b.name, address: address(b), open_in_browser: b.clients.size > 0 };
			out.selected_by_user = b.presence.selection.filter((id) => b.items.has(id));
			if (b.presence.view) out.user_sees = b.presence.view;
			const info = await app.projectInfo(b);
			if (info.ok) {
				out.film = { name: info.name, size: `${info.width}×${info.height}`, fps: info.fps, duration: +info.duration.toFixed(2) };
				out.project_scenes = info.scenes.map((s) => `${s.name} ${s.start.toFixed(2)}–${(s.start + s.dur).toFixed(2)}`);
			} else {
				out.project_code = info.log.split('\n').slice(0, 12).join('\n');
			}
			out.items = [];
			for (const it of b.items.values()) {
				if (want && !want.has(it.id)) continue;
				const o = { ...it };
				for (const k of ['x', 'y', 'w', 'h']) if (k in o) o[k] = round(o[k]);
				delete o.z;
				delete o.ar;
				if (typeof o.code === 'string' && o.code.trim()) {
					const r = await app.build(b.dir, o.code);
					o.builds = r.ok ? true : r.log.split('\n').slice(0, 8).join('\n');
					if (!code && !want) o.code = `(${o.code.split('\n').length} lines, read with ids)`;
				}
				out.items.push(o);
			}
			return text(JSON.stringify(out, null, 1));
		},

		async add({ project: name, items, frame, near, show = true }) {
			const b = pick(name);
			if (!Array.isArray(items) || !items.length) throw new Error('items is a list of cards');
			const made = [];
			const ids = new Set(b.items.keys());
			for (const raw of items) {
				if (!['note', 'scene', 'asset', 'frame', 'link'].includes(raw.type)) throw new Error(`type is one of note, scene, asset, frame, link (got ${raw.type})`);
				const it = clean(raw, b);
				let id = typeof raw.id === 'string' ? raw.id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) : '';
				if (id && ids.has(id)) throw new Error(`There is already a card ${id}: change it with \`update\`, or pick another id.`);
				it.id = id || app.newId();
				ids.add(it.id);
				made.push(it);
			}
			for (const it of made) {
				if (it.type !== 'link') continue;
				if (!ids.has(it.from) || !ids.has(it.to)) throw new Error(`A link needs \`from\` and \`to\`, ids of cards on the board or in this call (got ${it.from} → ${it.to}).`);
			}
			for (const it of made) {
				if (it.type === 'asset' && (it.kind === 'image' || it.kind === 'video')) {
					const m = await app.probe(b.path(it.path));
					if (m.width && m.height) it.ar = +(m.width / m.height).toFixed(4);
				}
				if (it.type === 'scene' && !it.code && !it.scene && !it.title) it.title = 'Scene';
				if (it.type === 'scene' && it.code && !it.dur) it.dur = 3;
			}

			// ---- place what has no position: a row, wrapped, below everything or beside `near`
			const loose = made.filter((it) => it.type !== 'link' && !(Number.isFinite(it.x) && Number.isFinite(it.y)));
			const fixed = made.filter((it) => it.type !== 'link' && !loose.includes(it));
			if (loose.length) {
				// one row, left to right: laid out at the origin first, then given a free place
				let x = 0;
				const y = 0;
				let rowH = 0;
				let bw = 0;
				for (const it of loose) {
					const s = size(it);
					it.x = x;
					it.y = 0;
					if (!it.w && it.type !== 'frame') it.w = s.w;
					x += s.w + 64;
					bw = x - 64;
					rowH = Math.max(rowH, s.h);
				}
				const bh = y + rowH;
				const pad = frame ? { l: 40, t: 56, r: 40, b: 40 } : { l: 0, t: 0, r: 0, b: 0 };
				const there = cards(b).map((it) => ({ x: it.x, y: it.y, ...size(it) }));
				const all = bounds(cards(b));
				const anchor = near && b.items.get(near);
				let ox = 0;
				let oy = 0;
				if (anchor && anchor.type !== 'link') {
					// to the right of the card, and of whatever else is in the way there
					ox = anchor.x + size(anchor).w + 72 + pad.l;
					oy = anchor.y;
					for (let moved = true; moved; ) {
						moved = false;
						for (const r of there) {
							if (r.x < ox + bw + pad.r + 24 && r.x + r.w > ox - pad.l - 24 && r.y < oy + bh + pad.b + 24 && r.y + r.h > oy - pad.t - 24) {
								ox = r.x + r.w + 72 + pad.l;
								moved = true;
							}
						}
					}
				} else if (all) {
					ox = all.x0 + pad.l;
					oy = all.y1 + 96 + pad.t;
				}
				for (const it of loose) (it.x += ox), (it.y += oy);
			}
			for (const it of fixed) if (!it.w && it.type !== 'frame') it.w = size(it).w;
			const placed = made.filter((it) => it.type !== 'link' && it.type !== 'frame');
			if (frame && placed.length) {
				const r = bounds(placed);
				made.unshift({ id: app.newId(), type: 'frame', title: frame, x: r.x0 - 40, y: r.y0 - 56, w: r.x1 - r.x0 + 80, h: r.y1 - r.y0 + 96 });
			}
			for (const it of made) if (it.type === 'frame') (it.w ??= 600), (it.h ??= 400);
			let z = Math.max(0, ...cards(b).map((it) => it.z ?? 0));
			for (const it of made) if (it.type !== 'link' && it.type !== 'frame') it.z = ++z;

			b.apply(made.map((it) => ({ id: it.id, patch: it })), 'claude');
			const focus = made.filter((it) => it.type !== 'link').map((it) => it.id);
			let seen = '';
			if (show) seen = present(b, focus, false);
			const notes = (await Promise.all(made.map((it) => compileNote(b, it)))).filter(Boolean);
			return text(
				[`Added ${made.map((it) => `${it.type} ${it.id}`).join(', ')}.`, ...notes, seen].filter(Boolean).join('\n'),
			);
		},

		async update({ project: name, items }) {
			const b = pick(name);
			const ops = [];
			for (const raw of items ?? []) {
				const cur = b.items.get(raw.id);
				if (!cur) throw new Error(`There is no card ${raw.id}.`);
				const patch = clean({ ...raw, type: undefined }, b, cur);
				delete patch.type;
				if (!Object.keys(patch).length) continue;
				// a card shows its sketch or a scene of the project: the one given last
				if ('code' in patch && !('scene' in patch) && cur.scene) patch.scene = null;
				ops.push({ id: raw.id, patch });
			}
			b.apply(ops, 'claude');
			const notes = (await Promise.all(ops.filter((o) => 'code' in o.patch).map((o) => compileNote(b, b.items.get(o.id))))).filter(Boolean);
			return text([`Changed ${ops.map((o) => o.id).join(', ') || 'nothing'}.`, ...notes].join('\n'));
		},

		async remove({ project: name, ids }) {
			const b = pick(name);
			const gone = new Set((ids ?? []).filter((id) => b.items.has(id)));
			for (const it of b.items.values()) if (it.type === 'link' && (gone.has(it.from) || gone.has(it.to))) gone.add(it.id);
			b.apply([...gone].map((id) => ({ id, patch: null })), 'claude');
			return text(gone.size ? `Removed ${[...gone].join(', ')}.` : 'None of these are on the board.');
		},

		async show({ project: name, ids, play }) {
			const b = pick(name);
			const list = (ids ?? []).filter((id) => b.items.has(id));
			if (ids?.length && !list.length) throw new Error('None of these are on the board.');
			return text(present(b, list, !!play));
		},

		async render({ project: name, id, scene, times, count }) {
			const b = pick(name);
			let code = null;
			let start = 0;
			let dur = 3;
			let what = scene && scene !== '*' ? scene : 'the film';
			const it = id ? b.items.get(id) : null;
			if (id && (!it || it.type !== 'scene')) throw new Error(`${id} is not a scene card.`);
			if (it?.scene) {
				scene = it.scene;
				what = it.scene === '*' ? 'the film' : it.scene;
			} else if (it) {
				if (!it.code?.trim()) throw new Error(`${id} is an idea without code: give it \`code\` or \`scene\` first.`);
				code = it.code;
				start = it.start ?? 0;
				dur = it.dur ?? 3;
				what = it.title || id;
			}
			const built = await app.build(b.dir, code);
			if (!built.ok) return fail(`It does not build:\n${built.log}`);
			if (code === null) {
				const info = await app.projectInfo(b);
				if (!info.ok) return fail(info.log ?? info.error ?? 'The project could not be loaded.');
				if (scene && scene !== '*') {
					const s = info.scenes.find((s) => s.name === scene);
					if (!s) throw new Error(`The project has no scene ${scene}. It has: ${info.scenes.map((s) => s.name).join(', ')}.`);
					start = s.start;
					dur = s.dur;
				} else {
					dur = info.duration;
				}
			}
			const n = Math.min(12, Math.max(1, count ?? 4));
			const rel = Array.isArray(times) && times.length ? times.slice(0, 12).map(Number).filter(Number.isFinite) : Array.from({ length: n }, (_, i) => (dur * (i + 0.5)) / n);
			const out = path.join(b.dir, '.effects/board/frames', crypto.randomBytes(6).toString('hex') + '.png');
			const r = await app.renderer({ op: 'frames', wasm: built.wasm, dir: b.dir, root: app.root, times: rel.map((t) => start + t), start, dur, out });
			if (r.error) return fail(`Could not draw it: ${r.error}`);
			const data = fs.readFileSync(r.out).toString('base64');
			fs.rmSync(r.out, { force: true });
			const said = [`${what}: ${rel.length === 1 ? `the frame at ${rel[0].toFixed(2)} s` : `${rel.length} frames`} of ${dur.toFixed(2)} s (${r.ms.reduce((a, c) => a + c, 0)} ms on the CPU).`];
			if (r.logs.length) said.push('fx said: ' + r.logs.join(' · '));
			return { content: [{ type: 'image', data, mimeType: 'image/png' }, { type: 'text', text: said.join('\n') }] };
		},

		async assets({ project: name, kind }) {
			const b = pick(name);
			const list = b.assets().filter((a) => !kind || a.kind === kind);
			if (!list.length) return text(`${b.name} has no ${kind ?? 'asset'} files.`);
			const rows = [];
			for (const a of list.slice(0, 200)) {
				let extra = '';
				if (a.kind !== 'font' && list.length <= 60) {
					const m = await app.probe(b.path(a.path));
					extra = [m.width && `${m.width}×${m.height}`, m.duration && a.kind !== 'image' && `${m.duration.toFixed(1)} s`].filter(Boolean).join(' ');
				}
				rows.push(`${a.kind.padEnd(5)} ${a.path}  ${a.size > 1 << 20 ? (a.size / (1 << 20)).toFixed(1) + ' MB' : Math.ceil(a.size / 1024) + ' kB'}${extra ? '  ' + extra : ''}${a.render ? '  (rendered)' : ''}`);
			}
			if (list.length > 200) rows.push(`… and ${list.length - 200} more`);
			return text(rows.join('\n'));
		},
	};

	// Moves the browsers' view; opens one when nobody is looking.
	function present(b, ids, play) {
		const msg = { ids, play };
		if (b.clients.size || process.env.BOARD_NO_OPEN) {
			if (!b.clients.size) return ((b.pending = msg), `The board is not open in a browser: its address is ${address(b)}.`);
			b.send('show', msg);
			return `The user's board moved there.`;
		}
		b.pending = msg;
		return app.openBrowser(address(b)) ? `The board was not open: opened ${address(b)} in the user's browser.` : `The board is not open in a browser: its address is ${address(b)}.`;
	}

	async function handle(msg) {
		if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
			return msg && 'id' in msg && !('result' in msg) && !('error' in msg) ? { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid request' } } : null;
		}
		const answer = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
		if (!('id' in msg)) return null; // a notification
		switch (msg.method) {
			case 'initialize': {
				const asked = msg.params?.protocolVersion;
				return answer({
					protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
					capabilities: { tools: {} },
					serverInfo: { name: 'effects-board', title: 'effects board', version: '1.0.0' },
					instructions: INSTRUCTIONS,
				});
			}
			case 'ping':
				return answer({});
			case 'tools/list':
				return answer({ tools: TOOLS });
			case 'tools/call': {
				const fn = tools[msg.params?.name];
				if (!fn) return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${msg.params?.name}` } };
				try {
					return answer(await fn(msg.params.arguments ?? {}));
				} catch (e) {
					return answer(fail(String(e.message ?? e)));
				}
			}
			case 'resources/list':
				return answer({ resources: [] });
			case 'prompts/list':
				return answer({ prompts: [] });
			default:
				return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
		}
	}
	return { handle, tools: TOOLS };
}

// ---------------------------------------------------------------- stdio

// `node board/mcp.mjs [projects directory | project]`: the same server on
// stdin and stdout, one JSON message a line. It passes everything on to a
// running board that serves the same directory, and starts one when there is
// none (which then stays up for the browser).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const HERE = path.dirname(fileURLToPath(import.meta.url));
	const target = path.resolve(process.argv[2] ?? path.join(HERE, '../projects'));
	const first = parseInt(process.env.BOARD_PORT ?? '4400');
	const ping = async (port) => {
		try {
			const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(800) });
			const j = await r.json();
			return j.app === 'effects-board' ? j : { other: true };
		} catch (e) {
			return e.name === 'TimeoutError' ? { other: true } : null;
		}
	};
	const serves = (j) => j.root === target || j.root === path.dirname(target);
	async function find() {
		for (let port = first; port < first + 10; port++) {
			const j = await ping(port);
			if (j && !j.other && serves(j)) return port;
			if (j) continue; // someone else's port
			const log = fs.openSync(path.join(HERE, '.cache/server.log'), 'a');
			spawn(process.execPath, [path.join(HERE, 'server.mjs'), target, '--port', String(port)], { detached: true, stdio: ['ignore', log, log] }).unref();
			for (let i = 0; i < 50; i++) {
				await new Promise((r) => setTimeout(r, 100));
				const up = await ping(port);
				if (up && !up.other) return port;
			}
			throw new Error('the board did not start: see board/.cache/server.log');
		}
		throw new Error(`no free port from ${first} to ${first + 9}`);
	}
	fs.mkdirSync(path.join(HERE, '.cache'), { recursive: true });
	let port = null; // a promise: several requests may be waiting for the one board
	const post = async (line) => {
		const send = async () => fetch(`http://127.0.0.1:${await (port ??= find())}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
		let r;
		try {
			r = await send();
		} catch {
			port = null; // the board was stopped meanwhile
			r = await send();
		}
		return r.status === 202 ? null : await r.text();
	};
	let buf = '';
	let chain = Promise.resolve();
	process.stdin.setEncoding('utf8');
	process.stdin.on('data', (d) => {
		buf += d;
		const parts = buf.split('\n');
		buf = parts.pop();
		for (const line of parts) {
			if (!line.trim()) continue;
			// answers go out as they come; requests are not held up by one another
			post(line)
				.then((out) => out && (chain = chain.then(() => process.stdout.write(out.trim() + '\n'))))
				.catch((e) => {
					let id = null;
					try {
						id = JSON.parse(line).id ?? null;
					} catch {}
					if (id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: String(e.message ?? e) } }) + '\n');
				});
		}
	});
	process.stdin.on('end', () => process.exit(0));
}
