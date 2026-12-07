// Draws a built module's frames without a browser, on CanvasKit's CPU
// backend: what lets Claude look at a scene. Run by server.mjs as a process
// of its own, with one JSON argument:
//
//   { op: 'info', wasm, dir, root }                       → the video's scenes and size
//   { op: 'frames', wasm, dir, root, times, start, dur,   → one PNG: a frame, or a
//     width, out }                                          sheet of frames with their times
//
// Prints one line of JSON.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import CanvasKitInit from 'canvaskit-wasm';
import { createSk } from '../shim/sk.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const job = JSON.parse(process.argv[2]);

function parseInfo(text) {
	const lines = text.split('\n');
	const meta = lines.pop().split('\t');
	return {
		scenes: lines.filter(Boolean).map((l) => {
			const [name, start, dur] = l.split('\t');
			return { name, start: +start, dur: +dur };
		}),
		width: +meta[1],
		height: +meta[2],
		fps: +meta[3],
		duration: +meta[4],
		name: meta[5] ?? '',
	};
}

const CK = await CanvasKitInit({ locateFile: (f) => path.join(HERE, 'node_modules/canvaskit-wasm/bin', f) });
const logs = [];
// fx asks for files by the paths the code names: the project's, or /fx/… for its own fonts
const files = {
	get(p) {
		const file = p.startsWith('/fx/') ? path.join(job.root, p.slice(4)) : path.resolve(job.dir, p);
		try {
			return new Uint8Array(fs.readFileSync(file));
		} catch {
			return undefined;
		}
	},
};
const sk = createSk(CK, { files, makeSurface: (w, h) => CK.MakeSurface(w, h), log: (s, err) => err && logs.push(s) });
const { instance } = await WebAssembly.instantiate(fs.readFileSync(job.wasm), sk.imports);
const ex = instance.exports;
sk.attach(ex.memory);
ex._start();
if (ex.board_init() < 0) {
	console.log(JSON.stringify({ error: 'the project returned no video' }));
	process.exit(0);
}
const info = parseInfo(sk.cstr(ex.board_info()));

if (job.op === 'info') {
	console.log(JSON.stringify(info));
	process.exit(0);
}

const times = job.times;
const sheet = times.length > 1;
const cols = sheet ? Math.min(times.length, times.length === 4 ? 2 : 3) : 1;
const rows = Math.ceil(times.length / cols);
const W = Math.round(job.width ?? (sheet ? 480 : 960));
const H = Math.round((W * info.height) / info.width);
const GAP = 8;
const LABEL = sheet ? 22 : 0;
ex.board_window(job.start ?? 0, job.dur ?? 3);

const cell = CK.MakeSurface(W, H);
const handle = sk.target(cell);
const out = sheet ? CK.MakeSurface(cols * W + (cols + 1) * GAP, rows * (H + LABEL) + (rows + 1) * GAP) : cell;
let font = null;
let ink = null;
if (sheet) {
	out.getCanvas().clear(CK.Color(17, 17, 16, 1));
	const data = fs.readFileSync(path.join(job.root, 'assets/fonts/jetbrains-mono-latin-400-normal.woff2'));
	const face = (CK.Typeface.MakeTypefaceFromData ?? CK.Typeface.MakeFreeTypeFaceFromData).call(CK.Typeface, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
	font = new CK.Font(face, 12);
	ink = new CK.Paint();
	ink.setColor(CK.Color(185, 183, 174, 1));
	ink.setAntiAlias(true);
}
const took = [];
times.forEach((t, i) => {
	const c = cell.getCanvas();
	const t0 = performance.now();
	c.save();
	c.scale(W / info.width, W / info.width);
	ex.board_frame(t, handle, W / info.width);
	c.restore();
	took.push(Math.round(performance.now() - t0));
	if (!sheet) return;
	const img = cell.makeImageSnapshot();
	const x = GAP + (i % cols) * (W + GAP);
	const y = GAP + Math.floor(i / cols) * (H + LABEL + GAP);
	out.getCanvas().drawImage(img, x, y, null);
	out.getCanvas().drawText(`${(t - (job.start ?? 0)).toFixed(2)} s`, x + 2, y + H + 15, ink, font);
	img.delete();
});
const img = out.makeImageSnapshot();
fs.mkdirSync(path.dirname(job.out), { recursive: true });
fs.writeFileSync(job.out, img.encodeToBytes());
console.log(JSON.stringify({ out: job.out, width: out.width(), height: out.height(), ms: took, logs: [...new Set(logs)].slice(0, 12), info }));
process.exit(0);
