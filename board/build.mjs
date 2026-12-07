// Compiles what the board previews to WebAssembly (js_wasm32), the way
// effects-website compiles its demos: fx and the scene's code in one module
// that draws through shim/sk.js.
//
// Three things can be built:
//   project          the whole project, as its effects_video() returns it
//   sketch, alone    one file with a `proc(s: fx.Shot)`, in a package of its own
//   sketch, inside   the same, but its `package` line names the project's
//                    package: it is compiled together with the project's files,
//                    so their helpers, colors and fonts are in scope, and it is
//                    drawn under the film's master and overlay
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_VERSION = 3;
const KEEP = 24; // built modules kept per project

// ---------------------------------------------------------------- toolchain

// odin, wasm-ld and ffmpeg: from PATH, else from nixpkgs (asked once, then
// remembered in board/.cache). Returns the environment to run them in.
let toolEnvCache = null;
export function toolEnv() {
	if (toolEnvCache) return toolEnvCache;
	const need = ['odin', 'wasm-ld', 'ffmpeg'];
	const has = (bin, env = process.env) => {
		try {
			execFileSync('sh', ['-c', `command -v ${bin}`], { stdio: 'pipe', env });
			return true;
		} catch {
			return false;
		}
	};
	if (need.every((b) => has(b))) return (toolEnvCache = process.env);
	const cache = path.join(ROOT, 'board/.cache/toolchain.json');
	let dirs = null;
	try {
		dirs = JSON.parse(fs.readFileSync(cache, 'utf8'));
		if (!dirs.every((d) => fs.existsSync(d))) dirs = null;
	} catch {}
	if (!dirs) {
		let out;
		try {
			out = execFileSync('nix', ['build', 'nixpkgs#odin', 'nixpkgs#lld', 'nixpkgs#ffmpeg', '--no-link', '--print-out-paths'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (e) {
			throw new Error('odin, wasm-ld (lld) and ffmpeg must be on PATH, or nix must be there to fetch them\n' + (e.stderr ?? e.message));
		}
		dirs = out.trim().split('\n').map((d) => path.join(d, 'bin')).filter((d) => need.some((b) => fs.existsSync(path.join(d, b))));
		fs.mkdirSync(path.dirname(cache), { recursive: true });
		fs.writeFileSync(cache, JSON.stringify(dirs));
	}
	return (toolEnvCache = { ...process.env, PATH: `${dirs.join(':')}:${process.env.PATH}` });
}

const run = (cmd, args, opts = {}) =>
	new Promise((resolve) => {
		execFile(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20, ...opts }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr, error }));
	});

// ---------------------------------------------------------------- sources

const odinFiles = (dir) => {
	try {
		return fs.readdirSync(dir).filter((f) => f.endsWith('.odin')).sort();
	} catch {
		return [];
	}
};

// The package a project's files declare, or null when it has no code yet.
export function projectPackage(dir) {
	for (const f of odinFiles(dir)) {
		const m = /^\s*package\s+([A-Za-z_]\w*)/m.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
		if (m) return m[1];
	}
	return null;
}

const stamp = (file) => {
	try {
		const s = fs.statSync(file);
		return `${file}:${s.size}:${s.mtimeMs}`;
	} catch {
		return `${file}:-`;
	}
};
const stamps = (dir) => odinFiles(dir).map((f) => stamp(path.join(dir, f)));
const fxStamp = () => [...stamps(path.join(ROOT, 'fx')), ...stamps(path.join(ROOT, 'sk'))];
const projectStamp = (dir) => [...stamps(dir), stamp(path.join(dir, 'timing.json'))];
const sha = (parts) => crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);

// The first procedure that takes a Shot is what a sketch draws.
export function sketchEntry(code) {
	return /^([A-Za-z_]\w*)\s*::\s*proc\s*\(\s*\w+\s*:\s*fx\.Shot\s*\)/m.exec(code)?.[1] ?? null;
}
export function sketchPackage(code) {
	return /^\s*package\s+([A-Za-z_]\w*)/m.exec(code)?.[1] ?? null;
}

// Where a project's scene is written: the procedure its Scene entry names as
// `draw` ("*" is the film itself, effects_video), from the comment above it to
// its closing brace in column 0. Null when the scenes are not a plain table.
export function sceneSource(dir, scene) {
	const files = odinFiles(dir).map((f) => ({ f, text: fs.readFileSync(path.join(dir, f), 'utf8') }));
	let proc = scene === '*' ? 'effects_video' : null;
	const name = scene.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	for (const { text } of files) {
		if (proc) break;
		proc = new RegExp(`\\{[^{}]*\\bname\\s*=\\s*"${name}"[^{}]*\\}`).exec(text)?.[0].match(/\bdraw\s*=\s*([A-Za-z_]\w*)/)?.[1] ?? null;
	}
	if (!proc) return null;
	for (const { f, text } of files) {
		const lines = text.split('\n');
		const at = lines.findIndex((l) => new RegExp(`^${proc}\\s*::\\s*proc\\b`).test(l));
		if (at < 0) continue;
		let from = at;
		while (from > 0 && /^(\/\/|@\()/.test(lines[from - 1])) from--;
		let to = at;
		if (!/\}\s*$/.test(lines[at]) || /\{\s*$/.test(lines[at])) while (to < lines.length - 1 && lines[to] !== '}') to++;
		return { file: f, proc, line: from + 1, code: lines.slice(from, to + 1).join('\n') };
	}
	return null;
}

// Writes a scene's procedure back to its file, if the file still holds `was`.
export function writeSceneSource(dir, scene, was, code) {
	const cur = sceneSource(dir, scene);
	if (!cur) return { error: 'gone' };
	if (cur.code !== was) return { error: 'changed', ...cur };
	const file = path.join(dir, cur.file);
	const lines = fs.readFileSync(file, 'utf8').split('\n');
	lines.splice(cur.line - 1, cur.code.split('\n').length, ...code.replace(/\n+$/, '').split('\n'));
	fs.writeFileSync(file, lines.join('\n'));
	return sceneSource(dir, scene) ?? { error: 'gone' };
}

// ---------------------------------------------------------------- the host

// The few procedures the page calls, appended to the package being built.
function host({ pkg, entry, inProject, timing, hasMain }) {
	const overrides = [];
	if (timing && !entry) {
		for (const [name, s] of Object.entries(timing.scenes ?? {})) {
			overrides.push(`\tfor &s in v.scenes do if s.name == ${JSON.stringify(name)} {s.start = ${+s.start}; s.dur = ${+s.dur}}`);
		}
		for (const [name, t] of Object.entries(timing.cues ?? {})) {
			overrides.push(`\tfor &c in v.cues do if c.name == ${JSON.stringify(name)} do c.t = ${+t}`);
		}
		if (overrides.length) overrides.push('\tv.duration = max(v.duration, fx.scenes_end(v))');
	}
	const video = inProject || !entry ? 'effects_video()' : 'fx.video({name = "sketch", scenes = one[:], background = fx.theme.night})';
	return `// Generated by board/build.mjs. Do not edit.
package ${pkg}

import "base:runtime"
import "core:fmt"
import fx "effects:fx"
import sk "effects:sk"

@(private = "file")
board_video: ^fx.Video
@(private = "file")
board_text: [16384]u8
@(private = "file")
board_start, board_dur: f32 = 0, 3

${hasMain ? '' : 'main :: proc() {}\n'}
${
	entry
		? `@(private = "file")
board_sketch :: proc(s: fx.Shot) {
	lt := s.t - board_start
	${entry}({t = s.t, lt = lt, p = board_dur > 0 ? lt / board_dur : 0, start = board_start, dur = board_dur})
}
`
		: ''
}
@(export)
board_init :: proc "c" () -> i32 {
	context = runtime.default_context()
${entry ? '\tone := [?]fx.Scene{{name = "sketch", start = -1e6, dur = 2e6, draw = board_sketch}}' : ''}
	v := ${video}
	if v == nil do return -1
${entry && inProject ? '\tv.scenes = make([]fx.Scene, 1)\n\tv.scenes[0] = one[0]' : ''}
${overrides.join('\n')}
	board_video = v
	return i32(len(v.scenes))
}

// One line per scene, "name\\tstart\\tdur", then "\\twidth\\theight\\tfps\\tduration\\tname".
@(export)
board_info :: proc "c" () -> cstring {
	context = runtime.default_context()
	v := board_video
	n := 0
	room := len(board_text) - 1
	for s in v.scenes do n += len(fmt.bprintf(board_text[n:room], "%s\\t%f\\t%f\\n", s.name, s.start, s.dur))
	n += len(fmt.bprintf(board_text[n:room], "\\t%d\\t%d\\t%d\\t%f\\t%s", v.width, v.height, v.fps, v.duration, v.name))
	board_text[n] = 0
	return cstring(&board_text[0])
}

// Where a sketch sits on the timeline: its Shot's start and dur.
@(export)
board_window :: proc "c" (start, dur: f32) {
	board_start, board_dur = start, dur
}

@(export)
board_frame :: proc "c" (t: f32, cv: rawptr, scale: f32) {
	context = runtime.default_context()
	f := fx.Frame{cv = (^sk.Canvas)(cv), t = t, preview = true, scale = scale}
	board_video.render(&f)
}
`;
}

// ---------------------------------------------------------------- building

const building = new Map(); // wasm path -> promise
const failed = new Map(); // wasm path -> compiler output

// Builds (or finds built) a module. `code` is a sketch's file; without it the
// project itself is built. Returns { ok, wasm, hash, mode, log }.
export function build(projectDir, code = null) {
	const pkg = projectPackage(projectDir);
	let mode = 'project';
	let entry = null;
	if (code !== null) {
		entry = sketchEntry(code);
		const own = sketchPackage(code);
		if (!own) return Promise.resolve(fail('The sketch needs a package line, for example:\n\npackage sketch\n\nimport fx "effects:fx"\n\nscene :: proc(s: fx.Shot) {\n}'));
		if (!entry) return Promise.resolve(fail('The sketch needs a procedure that takes a Shot, for example:\n\nscene :: proc(s: fx.Shot) {\n}'));
		mode = pkg && own === pkg ? 'inside' : 'alone';
	} else if (!pkg) {
		return Promise.resolve(fail('This project has no code yet.'));
	}
	const parts = [String(HOST_VERSION), mode, code ?? '', ...fxStamp()];
	if (mode !== 'alone') parts.push(...projectStamp(projectDir));
	const hash = sha(parts);
	const out = path.join(projectDir, '.effects/board');
	const wasm = path.join(out, `${hash}.wasm`);
	if (fs.existsSync(wasm)) return Promise.resolve({ ok: true, wasm, hash, mode, log: '' });
	if (failed.has(wasm)) return Promise.resolve({ ok: false, hash, mode, log: failed.get(wasm) });
	if (building.has(wasm)) return building.get(wasm);
	const job = compile({ projectDir, code, mode, entry, pkg, out, wasm, hash }).finally(() => building.delete(wasm));
	building.set(wasm, job);
	return job;
}
const fail = (log) => ({ ok: false, hash: sha([log]), mode: 'alone', log });

async function compile({ projectDir, code, mode, entry, pkg, out, wasm, hash }) {
	let env;
	try {
		env = toolEnv();
	} catch (e) {
		return { ok: false, hash, mode, log: e.message };
	}
	const src = path.join(out, 'src-' + hash);
	fs.rmSync(src, { recursive: true, force: true });
	fs.mkdirSync(src, { recursive: true });
	let hasMain = false;
	let timing = null;
	if (mode !== 'alone') {
		// The project's own files, linked in so #load and relative imports still work.
		for (const f of fs.readdirSync(projectDir)) {
			if (f.startsWith('.') || f === 'board' || f === 'board.json') continue;
			fs.symlinkSync(path.join(projectDir, f), path.join(src, f));
			if (f.endsWith('.odin') && /^main\s*::\s*proc/m.test(fs.readFileSync(path.join(projectDir, f), 'utf8'))) hasMain = true;
		}
		try {
			timing = JSON.parse(fs.readFileSync(path.join(projectDir, 'timing.json'), 'utf8'));
		} catch {}
	}
	if (code !== null) {
		fs.writeFileSync(path.join(src, 'board_sketch.odin'), code);
		if (/^main\s*::\s*proc/m.test(code)) hasMain = true;
	}
	fs.writeFileSync(path.join(src, 'board_host.odin'), host({ pkg: mode === 'alone' ? sketchPackage(code) : pkg, entry, inProject: mode === 'inside', timing, hasMain }));
	const tmp = path.join(out, `tmp-${hash}.wasm`);
	const r = await run('odin', ['build', src, '-target:js_wasm32', '-o:minimal', `-out:${tmp}`, `-collection:effects=${ROOT}`, '-define:EFFECTS_ROOT=/fx'], { env });
	let log = '';
	if (r.ok && fs.existsSync(tmp)) {
		fs.renameSync(tmp, wasm);
	} else {
		// errors name files in the build directory: show them as the project's
		log = ((r.stdout ?? '') + (r.stderr ?? '')).split(src + '/').join('').split(projectDir + '/').join('').replace(/board_sketch\.odin/g, 'sketch').trim() || String(r.error?.message ?? 'odin build failed');
		if (r.error?.code === 'ENOENT') log = 'odin is not on PATH';
		else if (/\(\d+:\d+\)/.test(log)) failed.set(wasm, log); // a compile error stays one until the code changes
		fs.rmSync(tmp, { force: true });
	}
	fs.rmSync(src, { recursive: true, force: true });
	prune(out);
	return { ok: !log, wasm, hash, mode, log };
}

function prune(out) {
	const files = fs
		.readdirSync(out)
		.filter((f) => /^[0-9a-f]+\.wasm$/.test(f))
		.map((f) => ({ f, t: fs.statSync(path.join(out, f)).mtimeMs }))
		.sort((a, b) => b.t - a.t);
	for (const { f } of files.slice(KEEP)) fs.rmSync(path.join(out, f), { force: true });
}

// ---------------------------------------------------------------- sound

// The film's sound as the renderer mixes it: the CLI's `effects mix` run on
// the project, kept until its code or the files it may play change (`media`
// stamps those). Returns { ok, file, hash }, or { ok: false, why, log } where
// why is 'cli' (not built), 'none' (the film has no sounds) or 'failed'.
const mixing = new Map(); // hash -> promise
const unmixed = new Map(); // hash -> why it gave nothing
export function mix(projectDir, media = []) {
	const cli = path.join(ROOT, 'build/effects');
	const hash = sha(['mix', stamp(cli), ...fxStamp(), ...projectStamp(projectDir), ...media]);
	if (!fs.existsSync(cli)) return Promise.resolve({ ok: false, why: 'cli', hash, log: 'Sound is mixed by the CLI, which is not built here: run ./build.sh shim cli' });
	const out = path.join(projectDir, '.effects/board');
	for (const ext of ['flac', 'wav']) {
		const file = path.join(out, `mix-${hash}.${ext}`);
		if (fs.existsSync(file)) return Promise.resolve({ ok: true, file, hash });
	}
	if (unmixed.has(hash)) return Promise.resolve({ ok: false, hash, ...unmixed.get(hash) });
	if (!mixing.has(hash)) mixing.set(hash, mixdown(cli, projectDir, out, hash).finally(() => mixing.delete(hash)));
	return mixing.get(hash);
}

async function mixdown(cli, projectDir, out, hash) {
	const none = (why, log) => {
		if (why !== 'failed' || /\(\d+:\d+\)/.test(log)) unmixed.set(hash, { why, log });
		return { ok: false, why, hash, log };
	};
	let env;
	try {
		env = toolEnv();
	} catch (e) {
		return none('failed', e.message);
	}
	fs.mkdirSync(out, { recursive: true });
	const tmp = path.join(out, `mixing-${hash}.wav`);
	const r = await run(cli, ['mix', projectDir, '--out', tmp], { env });
	const said = ((r.stdout ?? '') + (r.stderr ?? '')).split(projectDir + '/').join('').trim();
	if (!r.ok || !fs.existsSync(tmp)) {
		fs.rmSync(tmp, { force: true });
		return none('failed', said || String(r.error?.message ?? 'effects mix failed'));
	}
	if (/\bmixed 0 sounds\b/.test(said)) {
		fs.rmSync(tmp, { force: true });
		return none('none', '');
	}
	for (const f of fs.readdirSync(out)) if (/^mix-[0-9a-f]+\.(flac|wav)$/.test(f)) fs.rmSync(path.join(out, f), { force: true });
	// FLAC: a quarter of the float WAV to fetch, and every browser decodes it
	const packed = path.join(out, `mixing-${hash}.flac`);
	const c = await run('ffmpeg', ['-v', 'error', '-y', '-i', tmp, '-c:a', 'flac', '-sample_fmt', 's16', packed], { env });
	const ext = c.ok && fs.existsSync(packed) ? 'flac' : 'wav';
	const file = path.join(out, `mix-${hash}.${ext}`);
	fs.renameSync(ext === 'flac' ? packed : tmp, file);
	fs.rmSync(tmp, { force: true });
	fs.rmSync(packed, { force: true });
	return { ok: true, file, hash };
}

// ---------------------------------------------------------------- media

// A small picture of a video (a frame) or a sound (its waveform), cached.
export async function thumb(projectDir, rel, kind) {
	const file = path.join(projectDir, rel);
	const out = path.join(projectDir, '.effects/board/thumbs');
	const name = sha([stamp(file), kind]) + (kind === 'audio' ? '.png' : '.jpg');
	const dst = path.join(out, name);
	if (fs.existsSync(dst)) return dst;
	fs.mkdirSync(out, { recursive: true });
	const env = toolEnv();
	const args =
		kind === 'audio'
			? ['-v', 'error', '-y', '-i', file, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=640x160:colors=0xf2f0e6@0.75', '-frames:v', '1', dst]
			: ['-v', 'error', '-y', '-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', dst];
	let r = await run('ffmpeg', args, { env });
	if (!r.ok && kind !== 'audio') r = await run('ffmpeg', args.filter((a, i) => !(args[i - 1] === '-ss' || a === '-ss')), { env });
	return r.ok && fs.existsSync(dst) ? dst : null;
}

// Width, height and length of a media file, when ffprobe can tell.
export async function probe(file) {
	const r = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,codec_type:format=duration', '-of', 'json', file], { env: toolEnv() });
	if (!r.ok) return {};
	try {
		const j = JSON.parse(r.stdout);
		const v = (j.streams ?? []).find((s) => s.width);
		return { width: v?.width, height: v?.height, duration: parseFloat(j.format?.duration) || undefined };
	} catch {
		return {};
	}
}
