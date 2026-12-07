// Scenes that play. The drawing itself happens in worker.js, off this
// thread; this is the page's side of it: ask for a module, ask it for frames,
// get ImageBitmaps back.

// The worker's surface, and so the largest a card's picture gets.
export const MAX_W = 1280;
export const MAX_H = 720;

let worker = null;
let broken = null;
let n = 0;
let ids = 0;
const waiting = new Map();
const listeners = new Set();

function start() {
	worker = new Worker('/web/worker.js');
	worker.onmessage = ({ data: m }) => {
		if (m.event) return void listeners.forEach((fn) => fn(m));
		const w = waiting.get(m.n);
		waiting.delete(m.n);
		if (m.ok) w?.ok(m);
		else w?.fail(new Error(m.error));
	};
	worker.onerror = (e) => {
		// it could not start at all (no workers, no CanvasKit): every card says so
		broken = new Error('Scenes cannot be drawn here: ' + (e.message || 'the drawing worker did not start'));
		for (const w of waiting.values()) w.fail(broken);
		waiting.clear();
		listeners.forEach((fn) => fn({ event: 'broken', error: broken.message }));
	};
}
const call = (msg) =>
	new Promise((ok, fail) => {
		if (broken) return fail(broken);
		if (!worker) start();
		waiting.set(++n, { ok, fail });
		worker.postMessage({ ...msg, n });
	});

// Builds and starts a module: `query` is 'item=<id>' for a sketch, '' for the
// project. `id` names it in draw and drop; `ready` resolves to { info, mode }.
export function load(project, query) {
	const id = ++ids;
	return { id, ready: call({ op: 'load', id, project, query }) };
}
// A frame: video time t, w×h device pixels. `start` and `dur` are a sketch's
// place on the timeline. Resolves to { bitmap, ms, logs }.
export const draw = (id, frame) => call({ op: 'draw', id, ...frame });
export const drop = (id) => worker?.postMessage({ op: 'drop', id });
// The project's files changed: every module reads them anew.
export const restart = () => worker?.postMessage({ op: 'restart' });
// { event: 'stale', id }: a module got the files it missed; { event: 'broken', error }.
export const listen = (fn) => listeners.add(fn);
