// Where the board's scenes are drawn: off the page's thread, so compiling a
// shader or drawing a heavy frame never stalls the canvas people are moving.
//
// A module (fx and a scene's code as WebAssembly, built by board/build.mjs)
// draws through shim/sk.js on CanvasKit into one WebGL surface kept here;
// each finished frame goes back to the page as an ImageBitmap. Files a scene
// asks for (fonts, pictures) are fetched the first time one is missed, and
// the module is started again with them in place.
//
//   { op: 'load', n, id, project, query }       → { n, ok, info, mode } | { n, ok: false, error }
//   { op: 'draw', n, id, t, w, h, start, dur }  → { n, ok, bitmap, ms, logs } | { n, ok: false, error }
//   { op: 'drop', id }   { op: 'restart' }      (no answer)
//   ← { event: 'stale', id }                     its files arrived: draw its cards again
importScripts('/canvaskit/canvaskit.js');

// The shared surface, and so the largest a card's picture gets (engine.js knows these too).
const EW = 1280;
const EH = 720;

let booting = null;
const engine = () => (booting ??= boot());
async function boot() {
	const [{ createSk }, CK] = await Promise.all([import('/sk.js'), self.CanvasKitInit({ locateFile: (f) => '/canvaskit/' + f })]);
	const canvas = new OffscreenCanvas(EW, EH);
	// the GPU when there is one, Skia's CPU rasterizer otherwise
	const surface = CK.MakeWebGLCanvasSurface(canvas) ?? CK.MakeSWCanvasSurface(canvas);
	if (!surface) throw new Error('no drawing surface');
	return { CK, canvas, surface, createSk };
}

// What fx reads, by the path the code names: null = looked for and not there.
const files = new Map();
const fetching = new Map(); // path -> promise, while it is on its way
function fetchFile(project, p) {
	if (files.has(p)) return null;
	if (!fetching.has(p)) {
		const url = p.startsWith('/fx/assets/') ? p : p.startsWith('/') ? null : `/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(p)}`;
		const job = (url ? fetch(url) : Promise.reject())
			.then((r) => (r.ok ? r.arrayBuffer() : null))
			.then((buf) => files.set(p, buf ? new Uint8Array(buf) : null), () => files.set(p, null))
			.finally(() => fetching.delete(p));
		fetching.set(p, job);
	}
	return fetching.get(p);
}

function parseInfo(text) {
	const lines = text.split('\n');
	const meta = lines.pop().split('\t');
	return {
		scenes: lines.filter(Boolean).map((l) => {
			const [name, start, dur] = l.split('\t');
			return { name, start: +start, dur: +dur };
		}),
		width: +meta[1] || 1920,
		height: +meta[2] || 1080,
		fps: +meta[3] || 60,
		duration: +meta[4] || 0,
		name: meta[5] ?? '',
	};
}

class Module {
	constructor(eng, project, wasm) {
		this.eng = eng;
		this.project = project;
		this.wasm = wasm;
		this.missing = new Set();
		this.logs = [];
		this.ms = 0;
	}

	start() {
		this.sk?.dispose();
		const missing = this.missing;
		const lookup = {
			get: (p) => {
				const v = files.get(p);
				if (v === undefined) missing.add(p);
				return v ?? undefined;
			},
		};
		this.logs.length = 0;
		this.sk = this.eng.createSk(this.eng.CK, { files: lookup, log: (s, err) => err && this.logs.length < 20 && !this.logs.includes(s) && this.logs.push(s) });
		const inst = new WebAssembly.Instance(this.wasm, this.sk.imports);
		this.ex = inst.exports;
		this.sk.attach(this.ex.memory);
		this.ex._start();
		if (this.ex.board_init() < 0) throw new Error('the project returned no video');
		this.info = parseInfo(this.sk.cstr(this.ex.board_info()));
		this.handle = this.sk.target(this.eng.surface);
		this.dead = null;
	}

	// Fetches the files the last frames missed. True when some arrived: the
	// module was started again and should be drawn again.
	async settle() {
		if (!this.missing.size) return false;
		const want = [...this.missing];
		this.missing.clear();
		await Promise.all(want.map((p) => fetchFile(this.project, p)));
		const got = want.some((p) => files.get(p));
		if (got && !this.gone) this.start();
		return got;
	}

	// Draws video time t, w×h device pixels large, into a corner of the shared
	// surface (so a small card costs little). `start` and `dur` are a sketch's
	// place on the timeline.
	draw(t, w, h, start, dur) {
		if (this.dead) throw this.dead;
		const { surface, CK } = this.eng;
		const s = w / this.info.width;
		const c = surface.getCanvas();
		const t0 = performance.now();
		c.restoreToCount(1);
		c.save();
		c.clipRect(CK.XYWHRect(0, 0, w, h), CK.ClipOp.Intersect, false);
		c.scale(s, s);
		this.sk.resize(this.handle, w, h);
		try {
			this.ex.board_window(start, dur);
			this.ex.board_frame(t, this.handle, s);
		} catch (e) {
			// a trap leaves the module's memory in no state to go on with
			this.dead = new Error(this.logs.at(-1) ?? `the scene stopped at ${t.toFixed(2)} s (${e.message})`);
			throw this.dead;
		} finally {
			c.restoreToCount(1);
		}
		surface.flush();
		this.ms += (performance.now() - t0 - this.ms) * 0.2;
	}

	dispose() {
		this.gone = true;
		this.sk?.dispose();
		this.sk = null;
	}
}

const mods = new Map(); // id -> promise of a Module
const dropped = new Set();

async function load({ id, project, query }) {
	const [eng, res] = await Promise.all([engine(), fetch(`/api/wasm?project=${encodeURIComponent(project)}${query ? '&' + query : ''}`)]);
	if (!res.ok) {
		const j = await res.json().catch(() => ({}));
		throw new Error(j.log ?? j.error ?? `could not build (${res.status})`);
	}
	const m = new Module(eng, project, await WebAssembly.compile(await res.arrayBuffer()));
	m.mode = res.headers.get('x-mode');
	m.start();
	await m.settle();
	if (dropped.delete(id)) m.dispose();
	return m;
}

const ops = {
	async load(msg) {
		const job = load(msg);
		mods.set(msg.id, job);
		const m = await job;
		return { info: m.info, mode: m.mode };
	},
	async draw({ id, t, w, h, start, dur }) {
		const m = await mods.get(id);
		if (!m || m.gone) throw new Error('gone');
		m.draw(t, w, h, start, dur);
		// taken now, while the frame is still in the drawing buffer
		const bitmap = await createImageBitmap(m.eng.canvas, 0, 0, w, h);
		if (m.missing.size) m.settle().then((got) => got && postMessage({ event: 'stale', id }));
		return { bitmap, ms: m.ms, logs: m.logs.slice() };
	},
};

// One thing at a time, in the order asked: frames must not interleave on the one surface.
let queue = Promise.resolve();
onmessage = ({ data: msg }) => {
	if (msg.op === 'drop') {
		const job = mods.get(msg.id);
		mods.delete(msg.id);
		dropped.add(msg.id);
		job?.then((m) => (dropped.delete(msg.id), m.dispose()), () => dropped.delete(msg.id));
		return;
	}
	if (msg.op === 'restart') {
		// the project's files changed: read them anew
		files.clear();
		queue = queue.then(async () => {
			for (const [id, job] of mods) {
				const m = await job.catch(() => null);
				if (!m || m.gone || m.dead) continue;
				try {
					m.start();
					await m.settle();
				} catch {}
				postMessage({ event: 'stale', id });
			}
		});
		return;
	}
	const run = () =>
		ops[msg.op](msg).then(
			(r) => postMessage({ n: msg.n, ok: true, ...r }, r.bitmap ? [r.bitmap] : []),
			(e) => postMessage({ n: msg.n, ok: false, error: String(e?.message ?? e) }),
		);
	// modules load side by side; frames wait their turn
	if (msg.op === 'load') run();
	else queue = queue.then(run);
};
