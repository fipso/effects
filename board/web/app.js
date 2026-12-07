// The board's page: an infinite canvas of notes, scenes, assets, frames and
// arrows, kept in step with the server (which Claude also writes to).
import * as engine from '/web/engine.js';
import { sound } from '/web/sound.js';

const { MAX_W, MAX_H } = engine;

const $ = (s, root = document) => root.querySelector(s);
const el = (tag, cls, text) => {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ICON = {
	play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>',
	pause: '<svg viewBox="0 0 24 24"><path d="M6 4.5h4v15H6zM14 4.5h4v15h-4z"/></svg>',
	code: '<svg viewBox="0 0 24 24"><path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/></svg>',
	sound: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5zM15.5 9a4.2 4.2 0 010 6M18 6.5a7.8 7.8 0 010 11"/></svg>',
	quiet: '<svg viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5"/></svg>',
	close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};
const COLORS = ['none', 'clay', 'gold', 'teal', 'violet', 'rose'];
const STARTER = (title) => `package sketch

import fx "effects:fx"

scene :: proc(s: fx.Shot) {
	fx.backdrop(.Night)
	if fx.group({o = fx.fade(s), y = 24 * (1 - fx.ep(s.lt, 0, 0.6))}) {
		fx.caption(${JSON.stringify(title || 'A scene.')}, {160, 440}, 112, fx.theme.nt)
	}
}
`;

const stage = $('#stage');
const world = $('#world');
const framesEl = $('#frames');
const cardsEl = $('#cards');
const linksEl = $('#links');

const S = {
	project: null,
	pkg: null, // the project's package name, when it has code
	client: uid(),
	items: new Map(),
	els: new Map(),
	sel: new Set(),
	view: { x: 0, y: 0, k: 1 },
	tool: 'select',
	undo: [],
	redo: [],
	pointer: { x: innerWidth / 2, y: innerHeight / 2 },
};
const q = () => `project=${encodeURIComponent(S.project)}`;

// ================================================================ sync

let sending = Promise.resolve();
function send(ops) {
	sending = sending
		.then(() => fetch(`/api/ops?${q()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: S.client, ops }) }))
		.then((r) => r.ok || toast('The board could not be saved.', { bad: true }))
		.catch(() => toast('The board is not reachable.', { bad: true }));
	return sending;
}

// What undoes an op, given the item as it is now.
function inverse(op) {
	const cur = S.items.get(op.id);
	if (!cur) return { id: op.id, patch: null };
	if (op.patch === null) return { id: op.id, patch: structuredClone(cur) };
	const patch = {};
	for (const k of Object.keys(op.patch)) patch[k] = cur[k] ?? null;
	return { id: op.id, patch };
}
function applyLocal(ops) {
	for (const op of ops) {
		const before = S.items.get(op.id);
		if (op.patch === null) {
			if (!before) continue;
			S.items.delete(op.id);
			unmount(op.id);
			S.sel.delete(op.id);
		} else {
			if (!before && !op.patch.type) continue;
			const it = { ...before, ...op.patch, id: op.id };
			S.items.set(op.id, it);
			mount(it, before);
		}
	}
	dirtyLinks();
	$('#empty').hidden = S.items.size > 0;
}
// A change made here: applied, sent, and remembered for undo.
function commit(ops, { undo = true } = {}) {
	ops = ops.filter(Boolean);
	if (!ops.length) return;
	if (undo) {
		S.undo.push({ back: ops.map(inverse).reverse(), forth: ops });
		if (S.undo.length > 200) S.undo.shift();
		S.redo.length = 0;
	}
	applyLocal(ops);
	send(ops);
}
function undo(redo = false) {
	const from = redo ? S.redo : S.undo;
	const to = redo ? S.undo : S.redo;
	const step = from.pop();
	if (!step) return;
	const ops = redo ? step.forth : step.back;
	to.push(step);
	applyLocal(ops);
	send(ops);
	select([]);
}

function listen() {
	const es = new EventSource(`/api/events?${q()}&client=${S.client}`);
	let lost = null;
	es.addEventListener('hello', async (e) => {
		lost?.remove();
		lost = null;
		const { rev, show } = JSON.parse(e.data);
		if (S.rev !== undefined && rev !== S.rev) await loadBoard();
		S.rev = rev;
		if (show) present(show);
	});
	es.addEventListener('ops', (e) => {
		const { ops, origin, rev } = JSON.parse(e.data);
		S.rev = rev;
		if (origin === S.client) return;
		const before = new Set(S.items.keys());
		applyLocal(ops);
		if (origin === 'claude') claudeDid(ops, before);
	});
	es.addEventListener('reset', (e) => {
		const { items, rev } = JSON.parse(e.data);
		S.rev = rev;
		reset(items);
	});
	es.addEventListener('show', (e) => present(JSON.parse(e.data)));
	es.addEventListener('files', (e) => filesChanged(JSON.parse(e.data)));
	es.onerror = () => (lost ??= toast('Lost the board. Reconnecting…', { bad: true, stay: true }));
}

async function loadBoard() {
	const r = await (await fetch(`/api/board?${q()}`)).json();
	S.pkg = r.package;
	S.rev = r.rev;
	reset(r.items);
}
function reset(items) {
	for (const id of [...S.els.keys()]) unmount(id);
	S.items = new Map(items.map((it) => [it.id, it]));
	S.sel.clear();
	for (const it of S.items.values()) mount(it);
	dirtyLinks();
	$('#empty').hidden = S.items.size > 0;
}

let presenceTimer = 0;
function presence() {
	clearTimeout(presenceTimer);
	presenceTimer = setTimeout(() => {
		const v = S.view;
		const view = { x: Math.round(-v.x / v.k), y: Math.round(-v.y / v.k), w: Math.round(innerWidth / v.k), h: Math.round(innerHeight / v.k) };
		fetch(`/api/presence?${q()}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection: [...S.sel], view }) }).catch(() => {});
		try {
			localStorage.setItem('board:view:' + S.project, JSON.stringify(S.view));
		} catch {}
	}, 250);
}

// ================================================================ view

const toWorld = (sx, sy) => ({ x: (sx - S.view.x) / S.view.k, y: (sy - S.view.y) / S.view.k });
// The view changes at once; the page is repainted once a frame, however many
// wheel events arrive in it.
function setView(v) {
	S.view = { x: v.x, y: v.y, k: clamp(v.k, 0.05, 4) };
	if (!moving) for (const p of players.values()) p.still();
	moving = true;
	clearTimeout(restTimer);
	restTimer = setTimeout(rest, 220);
	viewRaf ||= requestAnimationFrame(paintView);
}
const grid = $('#grid');
const shown = { step: 0, zoom: '' };
function paintView() {
	viewRaf = 0;
	const { x, y, k } = S.view;
	world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
	// dots every 24 units, thinned out when zoomed far away. Moving only slides the layer.
	let step = 24 * k;
	while (step < 14) step *= 2;
	if (step !== shown.step) {
		shown.step = step;
		grid.style.backgroundSize = `${step}px ${step}px`;
		grid.style.setProperty('--dot', clamp(0.05 + (step / 48) * 0.12, 0.06, 0.16));
	}
	const mod = (v) => ((v % step) + step) % step;
	grid.style.transform = `translate(${mod(x - step / 2)}px, ${mod(y - step / 2)}px)`;
	const zoom = Math.round(k * 100) + '%';
	if (zoom !== shown.zoom) $('#zoom').textContent = shown.zoom = zoom;
	wake();
}
// The view has stopped: cards are redrawn as sharp as they are now shown,
// and the one under the pointer may play.
function rest() {
	moving = false;
	wake();
	presence();
	const id = document.elementFromPoint(S.pointer.x, S.pointer.y)?.closest('.scene .view')?.parentElement.dataset.id;
	players.get(id)?.over();
}
let moving = false;
let restTimer = 0;
let viewRaf = 0;
let anim = 0;
function flyTo(v, ms = 420) {
	cancelAnimationFrame(anim);
	const from = { ...S.view };
	const t0 = performance.now();
	const step = (now) => {
		const p = clamp((now - t0) / ms, 0, 1);
		const e = 1 - Math.pow(1 - p, 3);
		// zoom is eased in log space so far flights feel even
		const k = from.k * Math.pow(v.k / from.k, e);
		const cx = (innerWidth / 2 - from.x) / from.k + ((innerWidth / 2 - v.x) / v.k - (innerWidth / 2 - from.x) / from.k) * e;
		const cy = (innerHeight / 2 - from.y) / from.k + ((innerHeight / 2 - v.y) / v.k - (innerHeight / 2 - from.y) / from.k) * e;
		setView({ k, x: innerWidth / 2 - cx * k, y: innerHeight / 2 - cy * k });
		if (p < 1) anim = requestAnimationFrame(step);
	};
	anim = requestAnimationFrame(step);
}
function zoomAt(sx, sy, k) {
	k = clamp(k, 0.05, 4);
	const w = toWorld(sx, sy);
	setView({ k, x: sx - w.x * k, y: sy - w.y * k });
}
// A card's box on the board. Sizes come from the ResizeObserver, so asking
// never makes the browser lay the page out in the middle of a frame.
const measured = new Map();
const rectOf = (id) => {
	const it = S.items.get(id);
	const e = S.els.get(id);
	if (!it || !e || it.type === 'link') return null;
	let m = measured.get(id);
	if (!m) measured.set(id, (m = { w: e.offsetWidth, h: e.offsetHeight }));
	return { x: it.x, y: it.y, w: m.w, h: m.h };
};
function boundsOf(ids) {
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
	for (const id of ids) {
		const r = rectOf(id);
		if (!r) continue;
		x0 = Math.min(x0, r.x), y0 = Math.min(y0, r.y), x1 = Math.max(x1, r.x + r.w), y1 = Math.max(y1, r.y + r.h);
	}
	return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function fit(ids, { fly = true, max = 1 } = {}) {
	const b = boundsOf(ids?.length ? ids : S.items.keys());
	if (!b) return fly ? flyTo({ x: innerWidth / 2, y: innerHeight / 2, k: 1 }) : setView({ x: innerWidth / 2, y: innerHeight / 2, k: 1 });
	const left = $('#drawer').hidden ? 0 : 308;
	const right = $('#panel').hidden ? 0 : $('#panel').offsetWidth + 12;
	const w = innerWidth - left - right;
	const k = clamp(Math.min((w - 160) / b.w, (innerHeight - 220) / b.h), 0.05, max);
	const v = { k, x: left + w / 2 - (b.x + b.w / 2) * k, y: innerHeight / 2 - (b.y + b.h / 2) * k };
	fly ? flyTo(v) : setView(v);
}

// ================================================================ items

function mount(it, before) {
	let e = S.els.get(it.id);
	if (!e) {
		e = MAKE[it.type]?.(it);
		if (!e) return;
		e.dataset.id = it.id;
		S.els.set(it.id, e);
		(it.type === 'frame' ? framesEl : it.type === 'link' ? linksEl : cardsEl).append(e);
		if (it.type !== 'link') sizes.observe(e);
	}
	SYNC[it.type](it, e, before);
}
function unmount(id) {
	const e = S.els.get(id);
	if (!e) return;
	sizes.unobserve(e);
	e._free?.();
	e.remove();
	S.els.delete(id);
	measured.delete(id);
}
const sizes = new ResizeObserver((entries) => {
	for (const en of entries) {
		const box = en.borderBoxSize?.[0];
		if (box) measured.set(en.target.dataset.id, { w: box.inlineSize, h: box.blockSize });
		else measured.delete(en.target.dataset.id);
	}
	dirtyLinks();
	wake();
});
const place = (it, e) => {
	e.style.left = it.x + 'px';
	e.style.top = it.y + 'px';
	if (it.w) e.style.width = it.w + 'px';
	if (it.type !== 'frame') e.style.zIndex = it.z ?? 0;
};

// ---- notes
function md(text) {
	const inline = (s) =>
		esc(s)
			.replace(/`([^`]+)`/g, '<code>$1</code>')
			.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
			.replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
			.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
	return text
		.split('\n')
		.map((l) => {
			let m;
			if ((m = /^#\s+(.*)/.exec(l))) return `<div class="h">${inline(m[1])}</div>`;
			if ((m = /^##+\s+(.*)/.exec(l))) return `<div class="h2">${inline(m[1])}</div>`;
			if ((m = /^\s*[-*•]\s+(.*)/.exec(l))) return `<div class="li">${inline(m[1])}</div>`;
			return `<div>${inline(l)}</div>`;
		})
		.join('');
}
function grow(ta) {
	ta.style.height = '0';
	ta.style.height = ta.scrollHeight + 'px';
}
// Edits text in place: a textarea over `host`, saved when focus leaves.
function editText(host, value, save, { single = false } = {}) {
	if (host.querySelector('textarea, input')) return;
	const ta = single ? el('input') : el('textarea');
	ta.value = value;
	ta.spellcheck = false;
	if (!single) ta.rows = 1;
	host.replaceChildren(ta);
	if (!single) grow(ta);
	ta.focus();
	ta.select?.();
	if (!single) ta.setSelectionRange(value.length, value.length);
	let done = false;
	const end = (keep) => {
		if (done) return;
		done = true;
		const text = keep ? ta.value : value;
		ta.remove();
		save(text);
	};
	ta.addEventListener('input', () => !single && grow(ta));
	ta.addEventListener('blur', () => end(true));
	ta.addEventListener('keydown', (e) => {
		e.stopPropagation();
		if (e.key === 'Escape') ta.blur();
		if (e.key === 'Enter' && (single || e.metaKey || e.ctrlKey)) ta.blur();
	});
	ta.addEventListener('pointerdown', (e) => e.stopPropagation());
}

const MAKE = {
	note(it) {
		const e = el('div', 'card note');
		e.append(el('div', 'body'), el('div', 'rs'), el('div', 'port'));
		const sw = el('div', 'swatches');
		for (const c of COLORS) {
			const b = el('button');
			b.dataset.color = c;
			b.title = c;
			b.onclick = () => commit([{ id: it.id, patch: { color: c } }]);
			sw.append(b);
		}
		e.append(sw);
		return e;
	},
	scene(it) {
		const e = el('div', 'card scene');
		e.innerHTML = `<div class="head"><span class="dot"></span><span class="title"></span><span class="ear" title="The film's sound plays under this card">${ICON.sound}</span><span class="len"></span></div>
<div class="view"><canvas></canvas><div class="msg"></div>
<div class="bar"><button class="play" title="Play, with the film's sound (Space)">${ICON.play}</button><div class="scrub"><i></i></div><span class="clock"></span><button class="edit" title="Code (E)">${ICON.code}</button></div></div>
<div class="desc"></div><div class="rs"></div><div class="port"></div>`;
		scenePlayer(it.id, e);
		return e;
	},
	asset(it) {
		const e = el('div', 'card asset');
		e.append(el('div', 'pic'), el('div', 'name'), el('div', 'rs'), el('div', 'port'));
		return e;
	},
	frame() {
		const e = el('div', 'frame');
		for (const s of 'tblr') e.append(el('div', 'edge ' + s));
		e.append(el('div', 'label'), el('div', 'rs'));
		return e;
	},
	link() {
		const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
		g.setAttribute('class', 'link');
		g.innerHTML = '<path class="hit"/><path class="line" marker-end="url(#arrow)"/><text></text>';
		return g;
	},
};

const SYNC = {
	note(it, e, before) {
		place(it, e);
		e.dataset.color = it.color ?? 'none';
		const body = e.firstChild;
		if (body.querySelector('textarea')) return;
		if (!before || before.text !== it.text) body.innerHTML = it.text ? md(it.text) : '<div class="ph">Write…</div>';
	},
	scene(it, e, before) {
		place(it, e);
		const title = $('.title', e);
		if (!title.querySelector('input')) title.textContent = it.title || (it.scene === '*' ? 'The whole film' : it.scene) || it.of || 'Scene';
		const desc = $('.desc', e);
		if (!desc.querySelector('textarea')) desc.textContent = it.text ?? '';
		e._player.sync(it, before);
	},
	asset(it, e, before) {
		place(it, e);
		if (before && before.path === it.path) return;
		e.dataset.kind = it.kind ?? 'file';
		const pic = e.firstChild;
		const src = `/file?${q()}&path=${encodeURIComponent(it.path)}`;
		const thumb = `/thumb?${q()}&path=${encodeURIComponent(it.path)}`;
		$('.name', e).textContent = it.path;
		pic.replaceChildren();
		if (it.ar) pic.style.aspectRatio = it.kind === 'image' || it.kind === 'video' ? it.ar : '';
		const missing = () => {
			pic.style.aspectRatio = '';
			pic.replaceChildren(el('div', 'missing', 'not there any more'));
		};
		if (it.kind === 'image') {
			const img = el('img');
			img.draggable = false;
			img.onerror = missing;
			img.onload = () => (pic.style.aspectRatio = '');
			img.src = src;
			pic.append(img);
		} else if (it.kind === 'video') {
			// the picture ffmpeg cut out of it stands in until it plays (and for files browsers cannot play)
			const v = el('video');
			v.muted = v.loop = v.playsInline = true;
			v.preload = 'none';
			v.poster = thumb;
			v.src = src;
			pic.append(v);
			e.onpointerenter = () => v.play().catch(() => {});
			e.onpointerleave = () => v.pause();
		} else if (it.kind === 'audio') {
			const img = el('img');
			img.draggable = false;
			img.onerror = () => img.remove();
			img.src = thumb;
			const a = new Audio();
			a.preload = 'none';
			a.src = src;
			const b = el('button', 'play');
			const show = () => (b.innerHTML = a.paused ? ICON.play : ICON.pause);
			show();
			b.onclick = () => (a.paused ? a.play().catch(() => {}) : a.pause());
			a.onplay = a.onpause = a.onended = show;
			e._free = () => a.pause();
			pic.append(b, img);
		} else if (it.kind === 'font') {
			const fam = 'asset-' + it.id;
			new FontFace(fam, `url("${src}")`).load().then((f) => document.fonts.add(f), missing);
			pic.style.fontFamily = `"${fam}", var(--sans)`;
			pic.innerHTML = 'Aa Bb Cc<small>The quick brown fox · 0123456789</small>';
		} else {
			missing();
		}
	},
	frame(it, e) {
		place(it, e);
		e.style.height = (it.h ?? 400) + 'px';
		const label = $('.label', e);
		if (!label.querySelector('input')) label.textContent = it.title || 'Frame';
	},
	link(it, e) {
		$('text', e).textContent = it.label ?? '';
	},
};

// ---- links
let linksPending = false;
function dirtyLinks() {
	if (linksPending) return;
	linksPending = true;
	requestAnimationFrame(() => {
		linksPending = false;
		for (const it of S.items.values()) if (it.type === 'link') drawLink(it);
	});
}
// A curve from the edge of one box to the edge of another, leaving the side that faces it.
function curve(a, b) {
	const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
	const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
	const dx = bc.x - ac.x;
	const dy = bc.y - ac.y;
	const gap = 7;
	let p0, p1, c0, c1;
	if (Math.max(a.y, b.y) < Math.min(a.y + a.h, b.y + b.h)) {
		const s = Math.sign(dx) || 1;
		// straight across where the two overlap, else from center to center
		const lo = Math.max(a.y, b.y) + 14;
		const hi = Math.min(a.y + a.h, b.y + b.h) - 14;
		p0 = { x: ac.x + (s * a.w) / 2 + s * gap, y: lo <= hi ? (lo + hi) / 2 : ac.y };
		p1 = { x: bc.x - (s * b.w) / 2 - s * gap, y: lo <= hi ? (lo + hi) / 2 : bc.y };
		const bend = clamp(Math.abs(p1.x - p0.x) / 2, 10, 140);
		c0 = { x: p0.x + s * bend, y: p0.y };
		c1 = { x: p1.x - s * bend, y: p1.y };
	} else {
		const s = Math.sign(dy) || 1;
		const lo = Math.max(a.x, b.x) + 14;
		const hi = Math.min(a.x + a.w, b.x + b.w) - 14;
		p0 = { x: lo <= hi ? (lo + hi) / 2 : ac.x, y: ac.y + (s * a.h) / 2 + s * gap };
		p1 = { x: lo <= hi ? (lo + hi) / 2 : bc.x, y: bc.y - (s * b.h) / 2 - s * gap };
		const bend = clamp(Math.abs(p1.y - p0.y) / 2, 10, 140);
		c0 = { x: p0.x, y: p0.y + s * bend };
		c1 = { x: p1.x, y: p1.y - s * bend };
	}
	return { d: `M${p0.x} ${p0.y}C${c0.x} ${c0.y} ${c1.x} ${c1.y} ${p1.x} ${p1.y}`, mid: { x: (p0.x + 3 * c0.x + 3 * c1.x + p1.x) / 8, y: (p0.y + 3 * c0.y + 3 * c1.y + p1.y) / 8 } };
}
function drawLink(it) {
	const e = S.els.get(it.id);
	const a = rectOf(it.from);
	const b = rectOf(it.to);
	if (!e) return;
	e.style.display = a && b ? '' : 'none';
	if (!a || !b) return;
	const c = curve(a, b);
	e.children[0].setAttribute('d', c.d);
	e.children[1].setAttribute('d', c.d);
	e.children[2].setAttribute('x', c.mid.x);
	e.children[2].setAttribute('y', c.mid.y);
	e._mid = c.mid;
}
function editLink(id) {
	const it = S.items.get(id);
	const e = S.els.get(id);
	if (!it || !e?._mid) return;
	const input = el('input', 'link-edit');
	input.value = it.label ?? '';
	input.placeholder = 'label';
	input.style.left = e._mid.x + 'px';
	input.style.top = e._mid.y + 'px';
	cardsEl.append(input);
	input.focus();
	input.select();
	input.onpointerdown = (ev) => ev.stopPropagation();
	input.onkeydown = (ev) => {
		ev.stopPropagation();
		if (ev.key === 'Enter' || ev.key === 'Escape') input.blur();
	};
	input.onblur = () => {
		const label = input.value.trim();
		input.remove();
		if (label !== (it.label ?? '')) commit([{ id, patch: { label } }]);
	};
}

// ================================================================ scenes

// The modules cards play: one for the project, one per sketch. They live in
// the drawing worker; here is what the page knows of each.
const mods = new Map(); // key -> { id, promise, info, mode, error, ms, logs }
function moduleFor(key, query) {
	let m = mods.get(key);
	if (!m) {
		m = { id: 0, info: null, mode: null, error: null, ms: 0, logs: [] };
		// the server builds from the board as it has it: wait for what is still being sent
		m.promise = sending
			.then(() => {
				const job = engine.load(S.project, query);
				m.id = job.id;
				if (mods.get(key) !== m) engine.drop(m.id);
				return job.ready;
			})
			.then(
				(r) => ((m.info = r.info), (m.mode = r.mode)),
				(e) => (m.error = e),
			)
			.then(() => scenesDirty(key));
		mods.set(key, m);
	}
	return m;
}
function dropModule(key) {
	const m = mods.get(key);
	if (!m) return;
	if (m.id) engine.drop(m.id);
	mods.delete(key);
}
engine.listen((ev) => {
	if (ev.event === 'broken') return void toast(ev.error, { bad: true, stay: true });
	for (const [key, m] of mods) if (m.id === ev.id) scenesDirty(key);
});
const players = new Map();
// Cards to draw again: those of one module, or all of them.
function scenesDirty(key) {
	for (const p of players.values()) if (!key || p.key === key) p.dirty = true;
	wake();
}
function filesChanged({ code }) {
	if (code) {
		// what was built from the project's code is built again
		for (const [key, m] of [...mods]) if (key === 'project' || m.mode === 'inside' || m.error) dropModule(key);
		fetch(`/api/board?${q()}`).then((r) => r.json()).then((r) => (S.pkg = r.package)).catch(() => {});
	}
	engine.restart();
	scenesDirty();
	// the mix after the pictures: both are built from the same code, and the pictures are what is watched
	clearTimeout(remix);
	remix = setTimeout(() => sound.refresh(), 2000);
	if (!$('#drawer').hidden) drawer.load();
	if (!$('#panel').hidden) panel.refresh();
}

function scenePlayer(id, e) {
	const canvas = $('canvas', e);
	const ctx = canvas.getContext('bitmaprenderer');
	const msg = $('.msg', e);
	const view = $('.view', e);
	const len = $('.len', e);
	const clock = $('.clock', e);
	const scrub = $('.scrub', e);
	const p = { id, e, t: null, playing: false, latched: false, hover: false, dirty: true, drawn: false, key: null, win: { start: 0, dur: 3 }, state: 'idea' };
	players.set(id, p);
	e._player = p;
	e._free = () => {
		players.delete(id);
		clearTimeout(intent);
		sound.stop(p);
		if (p.key?.startsWith('item:')) dropModule(p.key);
	};
	const state = (s, text, err) => {
		if (p.state === s && msg.textContent === (text ?? '')) return;
		p.state = s;
		e.dataset.state = s;
		msg.className = 'msg' + (err ? ' err' : '');
		msg.textContent = text ?? '';
		canvas.style.visibility = s === 'ok' || err || (s === 'busy' && p.drawn) ? '' : 'hidden';
	};
	const setPlaying = () => {
		const on = p.latched || p.hover;
		if (e.classList.contains('playing') !== p.latched) {
			e.classList.toggle('playing', p.latched);
			$('.play', e).innerHTML = p.latched ? ICON.pause : ICON.play;
		}
		if (on === p.playing) return;
		p.playing = on;
		p.last = 0;
		if (on) wake();
	};
	p.latch = (on) => {
		p.latched = on ?? !p.latched;
		if (p.latched && (p.t === null || p.t >= p.win.dur - 0.05)) p.t = 0;
		setPlaying();
		// set playing by hand, a card is heard too: the film's sound under its scene
		if (!p.latched) return sound.stop(p);
		sound.play(p);
		if (sound.state === 'off' && !soundTold) toast(`No sound: ${sound.why.trim().split('\n')[0]}`, { bad: true }), (soundTold = true);
	};
	// The film's sound belongs under its own scenes, and under sketches compiled into it.
	p.voiced = () => p.key === 'project' || mods.get(p.key)?.mode === 'inside';
	p.heard = (on) => e.classList.toggle('heard', on);
	// The pointer plays a card it rests on. Cards that merely pass under it
	// while the board moves stay still: drawing them would stutter the move.
	let intent = 0;
	let inside = false;
	p.over = () => {
		inside = true;
		clearTimeout(intent);
		intent = setTimeout(() => {
			if (!inside || p.hover || moving || drag) return;
			p.hover = true;
			if (!p.latched) p.t = 0;
			setPlaying();
		}, 120);
	};
	p.still = () => {
		clearTimeout(intent);
		if (!p.hover) return;
		p.hover = false;
		setPlaying();
		if (!p.latched) {
			p.t = null;
			p.dirty = true;
			wake();
		}
	};

	p.sync = (it, before) => {
		const key = it.scene ? 'project' : it.code?.trim() ? 'item:' + id : null;
		if (before && key === 'item:' + id && before.code !== it.code) dropModule(key);
		if (p.key && p.key !== key && p.key.startsWith('item:')) dropModule(p.key);
		p.key = key;
		p.it = it;
		if (!before || before.at !== it.at) p.t = null; // at rest: see p.frame
		p.dirty = true;
		if (!key) {
			p.drawn = false;
			state('idea');
			msg.replaceChildren(el('span', null, 'An idea, not drawn yet.'));
			const b = el('button', null, 'Write its code');
			b.onclick = () => {
				commit([{ id, patch: { code: STARTER(it.title), dur: it.dur ?? 3 } }]);
				select([id]);
				panel.open(id);
			};
			msg.append(b);
			$('.len', e).textContent = '';
		}
		wake();
	};

	// Asks for the card's picture if it needs one. Returns true while it is playing.
	p.frame = (now) => {
		if (!p.key) return false;
		const m = moduleFor(p.key, p.key === 'project' ? '' : 'item=' + id);
		if (!m.info && !m.error) {
			// while it is built again, the card keeps the picture it had
			state('busy', p.drawn ? '' : p.key === 'project' ? 'Building the project…' : 'Building…');
			return false;
		}
		if (m.error) {
			state('error', m.error.message.trim().split('\n').slice(0, 5).join('\n'), true);
			return false;
		}
		const info = m.info;
		let win = { start: p.it.start ?? 0, dur: p.it.dur ?? 3 };
		if (p.key === 'project') {
			const sc = p.it.scene === '*' ? { start: 0, dur: info.duration } : info.scenes.find((s) => s.name === p.it.scene);
			if (!sc) {
				state('error', `The project has no scene called ${p.it.scene}.`, true);
				return false;
			}
			win = sc;
		}
		p.win = win;
		// at rest a card shows where its scrubber was left, or a moment a little way in
		if (p.t === null) p.t = p.it.at ?? win.dur * 0.4;
		const ar = info.width / info.height;
		if (p.ar !== ar) view.style.aspectRatio = p.ar = ar;
		if (p.playing) {
			// the card that is heard goes by the sound's clock, the others by the screen's
			const heard = sound.owner === p ? (sound.keep(), sound.time()) : null;
			if (heard !== null) p.t = heard;
			else if (p.last) p.t += (now - p.last) / 1000;
			p.last = now;
			if (p.t >= win.dur) p.t = win.dur > 0 ? p.t % win.dur : 0;
		}
		p.t = clamp(p.t, 0, Math.max(0, win.dur - 1e-3));
		// Only what is on screen is drawn, at the size it is shown. Where the
		// picture sits in its card is known from the styles (app.css: .scene .view).
		const r = rectOf(id);
		const { x, y, k } = S.view;
		const vw = (r.w - 12) * k;
		const left = x + (r.x + 6) * k;
		const top = y + (r.y + 35) * k;
		if (left + vw < 0 || top + vw / ar < 0 || left > innerWidth || top > innerHeight || vw < 4) return p.playing;
		const dpr = Math.min(devicePixelRatio || 1, 2);
		let w = Math.min(MAX_W, Math.floor(MAX_H * ar), Math.max(160, Math.round((vw * dpr) / 80) * 80));
		if (moving && p.drawn) w = p.w; // sizes change when the view has come to rest
		const h = Math.round(w / ar);
		const stale = p.dirty || p.w !== w || p.h !== h;
		if ((!p.playing && !stale) || p.pending) return p.playing;
		// cards at rest take turns, so one that plays is not kept waiting behind a board of them
		const still = !p.playing;
		if (still && stillsOut >= 2) return false;
		if (still) stillsOut++;
		p.pending = true;
		p.dirty = false;
		const t = p.t;
		engine
			.draw(m.id, { t: win.start + t, w, h, start: win.start, dur: win.dur })
			.then(
				(f) => {
					if (mods.get(p.key) !== m || !players.has(id)) return f.bitmap.close();
					if (canvas.width !== w || canvas.height !== h) (canvas.width = w), (canvas.height = h);
					ctx.transferFromImageBitmap(f.bitmap);
					p.w = w;
					p.h = h;
					p.drawn = true;
					m.ms = f.ms;
					m.logs = f.logs;
					state('ok');
					const total = `${win.dur.toFixed(win.dur < 10 ? 2 : 1)} s`;
					if (p.total !== total) len.textContent = p.total = total;
					clock.textContent = `${t.toFixed(2)} / ${win.dur.toFixed(2)}`;
					scrub.style.setProperty('--p', win.dur > 0 ? t / win.dur : 0);
					if (panel.id === id) panel.status(m);
				},
				(err) => mods.get(p.key) === m && err.message !== 'gone' && (m.error = err),
			)
			.finally(() => {
				p.pending = false;
				if (still) stillsOut--;
				wake();
			});
		return p.playing;
	};

	view.addEventListener('pointerenter', p.over);
	view.addEventListener('pointerleave', () => {
		inside = false;
		p.still();
	});
	$('.play', e).addEventListener('click', () => p.latch());
	$('.edit', e).addEventListener('click', () => {
		select([id]);
		panel.open(id);
	});
	// the scrubber: where it is left is the picture the card shows at rest
	$('.scrub', e).addEventListener('pointerdown', (ev) => {
		ev.stopPropagation();
		ev.preventDefault();
		const bar = ev.currentTarget;
		bar.setPointerCapture(ev.pointerId);
		p.latch(false);
		const at = (x) => {
			const r = bar.getBoundingClientRect();
			p.t = clamp((x - r.left) / r.width, 0, 1) * p.win.dur;
			clearTimeout(intent);
			p.hover = false;
			setPlaying();
			p.dirty = true;
			wake();
		};
		at(ev.clientX);
		bar.onpointermove = (m) => at(m.clientX);
		bar.onpointerup = () => {
			bar.onpointermove = bar.onpointerup = null;
			commit([{ id, patch: { at: +p.t.toFixed(3) } }], { undo: false });
		};
	});
	return p;
}

let soundTold = false;
let remix = 0;
let raf = 0;
let stillsOut = 0; // pictures of cards at rest that the worker has yet to send
function tick(now) {
	raf = 0;
	let again = false;
	for (const p of players.values()) again = p.frame(now) || again;
	if (again) raf = requestAnimationFrame(tick);
}
const wake = () => (raf ||= requestAnimationFrame(tick));

// ================================================================ selection

function select(ids, add = false) {
	if (!add) S.sel.clear();
	for (const id of ids) S.sel.has(id) && add ? S.sel.delete(id) : S.sel.add(id);
	for (const [id, e] of S.els) {
		e.classList.toggle('sel', S.sel.has(id));
		e.classList.toggle('solo', S.sel.size === 1 && S.sel.has(id));
	}
	if (!$('#panel').hidden) {
		const only = S.sel.size === 1 ? S.items.get([...S.sel][0]) : null;
		if (only?.type === 'scene') panel.open(only.id);
	}
	presence();
}
const linksOf = (ids) => [...S.items.values()].filter((it) => it.type === 'link' && (ids.has(it.from) || ids.has(it.to))).map((it) => it.id);
function remove(ids) {
	const all = new Set(ids);
	for (const id of linksOf(all)) all.add(id);
	if (panel.id && all.has(panel.id)) panel.close();
	commit([...all].map((id) => ({ id, patch: null })));
}
const topZ = () => Math.max(0, ...[...S.items.values()].map((it) => it.z ?? 0));
function create(it, { edit = false, pick = true } = {}) {
	it.id ??= uid();
	if (it.type !== 'link' && it.type !== 'frame') it.z = topZ() + 1;
	commit([{ id: it.id, patch: it }]);
	if (pick) select([it.id]);
	if (edit) beginEdit(it.id);
	return it.id;
}
function beginEdit(id) {
	const it = S.items.get(id);
	const e = S.els.get(id);
	if (!it || !e) return;
	if (it.type === 'note') {
		editText(e.firstChild, it.text ?? '', (text) => {
			const cur = S.items.get(id);
			if (!cur) return;
			if (!text.trim() && !(cur.text ?? '').trim()) return remove([id]);
			if (text !== (cur.text ?? '')) commit([{ id, patch: { text } }]);
			else SYNC.note(cur, e);
			dirtyLinks();
		});
	} else if (it.type === 'scene' || it.type === 'frame') {
		const host = $(it.type === 'scene' ? '.title' : '.label', e);
		editText(host, it.title ?? '', (title) => {
			const cur = S.items.get(id);
			if (!cur) return;
			if (title.trim() !== (cur.title ?? '')) commit([{ id, patch: { title: title.trim() } }]);
			else SYNC[cur.type](cur, e);
		}, { single: true });
	} else if (it.type === 'link') {
		editLink(id);
	}
}
function editDesc(id) {
	const e = S.els.get(id);
	const it = S.items.get(id);
	const host = $('.desc', e);
	host.style.display = 'block';
	editText(host, it.text ?? '', (text) => {
		host.style.display = '';
		const cur = S.items.get(id);
		if (!cur) return;
		if (text.trim() !== (cur.text ?? '')) commit([{ id, patch: { text: text.trim() } }]);
		else SYNC.scene(cur, e, cur);
	});
}

// ================================================================ pointer

let drag = null;
let spaceHeld = false;
const idAt = (target) => target.closest?.('[data-id]')?.dataset.id ?? null;

stage.addEventListener('pointerdown', (e) => {
	if (e.target.closest('textarea, input, a, .swatches')) return;
	closePops();
	document.activeElement?.blur?.();
	const id = idAt(e.target);
	const it = id ? S.items.get(id) : null;
	const w = toWorld(e.clientX, e.clientY);
	const start = { sx: e.clientX, sy: e.clientY, wx: w.x, wy: w.y };

	if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceHeld)) {
		drag = { kind: 'pan', ...start, vx: S.view.x, vy: S.view.y };
		stage.classList.add('panning');
	} else if (e.button !== 0) {
		return;
	} else if (it && e.target.closest('.rs')) {
		select([id]);
		drag = { kind: 'resize', ...start, id, w: S.els.get(id).offsetWidth, h: it.h ?? 0, before: inverse({ id, patch: { w: 0, h: 0 } }) };
	} else if (it && it.type !== 'link' && (e.target.closest('.port') || S.tool === 'link')) {
		drag = { kind: 'link', ...start, from: id };
		stage.classList.add('linking');
	} else if (it && e.target.closest('button, .scrub')) {
		return;
	} else if (it) {
		if (e.shiftKey) select([id], true);
		else if (!S.sel.has(id)) select([id]);
		if (it.type !== 'link') drag = { kind: 'move', ...start, id, moved: false };
	} else if (S.tool === 'frame') {
		drag = { kind: 'frame', ...start, id: null };
	} else if (S.tool === 'note' || S.tool === 'scene') {
		drag = { kind: 'place', ...start };
	} else {
		drag = { kind: 'marquee', ...start, add: e.shiftKey, had: new Set(S.sel) };
		if (!e.shiftKey) select([]);
	}
	if (drag) {
		stage.setPointerCapture(e.pointerId);
		e.preventDefault();
	}
});

stage.addEventListener('pointermove', (e) => {
	S.pointer = { x: e.clientX, y: e.clientY };
	if (!drag) return;
	const w = toWorld(e.clientX, e.clientY);
	const dx = w.x - drag.wx;
	const dy = w.y - drag.wy;
	const far = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 3;
	if (drag.kind === 'pan') {
		setView({ k: S.view.k, x: drag.vx + e.clientX - drag.sx, y: drag.vy + e.clientY - drag.sy });
	} else if (drag.kind === 'move') {
		if (!drag.moved) {
			if (!far) return;
			drag.moved = true;
			// frames take along what lies in them
			const ids = new Set([...S.sel].filter((id) => S.items.get(id)?.type !== 'link'));
			for (const id of [...ids]) {
				const f = S.items.get(id);
				if (f.type !== 'frame') continue;
				for (const o of S.items.values()) {
					const r = o.type !== 'link' && o.type !== 'frame' ? rectOf(o.id) : null;
					if (r && r.x + r.w / 2 > f.x && r.x + r.w / 2 < f.x + f.w && r.y + r.h / 2 > f.y && r.y + r.h / 2 < f.y + f.h) ids.add(o.id);
				}
			}
			drag.from = new Map([...ids].map((id) => [id, { x: S.items.get(id).x, y: S.items.get(id).y }]));
			let z = topZ();
			drag.z = new Map([...ids].filter((id) => S.items.get(id).type !== 'frame').sort((a, b) => (S.items.get(a).z ?? 0) - (S.items.get(b).z ?? 0)).map((id) => [id, ++z]));
		}
		applyLocal([...drag.from].map(([id, p]) => ({ id, patch: { x: Math.round(p.x + dx), y: Math.round(p.y + dy), ...(drag.z.has(id) ? { z: drag.z.get(id) } : {}) } })));
	} else if (drag.kind === 'resize') {
		const it = S.items.get(drag.id);
		const min = it.type === 'frame' ? 120 : 140;
		const patch = { w: Math.round(Math.max(min, drag.w + dx)) };
		if (it.type === 'frame') patch.h = Math.round(Math.max(80, drag.h + dy));
		applyLocal([{ id: drag.id, patch }]);
		wake();
	} else if (drag.kind === 'marquee') {
		if (!far && !drag.on) return;
		drag.on = true;
		const m = $('#marquee');
		m.hidden = false;
		const x = Math.min(e.clientX, drag.sx), y = Math.min(e.clientY, drag.sy);
		const mw = Math.abs(e.clientX - drag.sx), mh = Math.abs(e.clientY - drag.sy);
		Object.assign(m.style, { left: x + 'px', top: y + 'px', width: mw + 'px', height: mh + 'px' });
		const a = toWorld(x, y);
		const b = toWorld(x + mw, y + mh);
		const hit = [];
		for (const it of S.items.values()) {
			const r = rectOf(it.id);
			if (!r) continue;
			const inside = r.x >= a.x && r.y >= a.y && r.x + r.w <= b.x && r.y + r.h <= b.y;
			const touch = r.x < b.x && r.x + r.w > a.x && r.y < b.y && r.y + r.h > a.y;
			if (it.type === 'frame' ? inside : touch) hit.push(it.id);
		}
		select([...(drag.add ? drag.had : []), ...hit]);
	} else if (drag.kind === 'frame') {
		if (!far && !drag.id) return;
		const patch = { x: Math.round(Math.min(w.x, drag.wx)), y: Math.round(Math.min(w.y, drag.wy)), w: Math.round(Math.abs(dx)), h: Math.round(Math.abs(dy)) };
		if (!drag.id) {
			drag.id = uid();
			applyLocal([{ id: drag.id, patch: { type: 'frame', title: 'Frame', ...patch } }]);
		} else applyLocal([{ id: drag.id, patch }]);
	} else if (drag.kind === 'link') {
		let draft = $('.draft', linksEl);
		if (!draft) {
			draft = document.createElementNS('http://www.w3.org/2000/svg', 'path');
			draft.setAttribute('class', 'draft');
			linksEl.append(draft);
		}
		const over = idAt(document.elementFromPoint(e.clientX, e.clientY) ?? stage);
		const to = over && over !== drag.from && S.items.get(over)?.type !== 'link' ? over : null;
		for (const [id, c] of S.els) c.classList.toggle('target', id === to);
		drag.to = to;
		draft.setAttribute('d', curve(rectOf(drag.from), to ? rectOf(to) : { x: w.x, y: w.y, w: 0, h: 0 }).d);
	}
});

function endDrag(e) {
	if (!drag) return;
	const d = drag;
	drag = null;
	stage.classList.remove('panning', 'linking');
	const w = toWorld(e.clientX, e.clientY);
	if (d.kind === 'move' && d.moved) {
		// the gesture as one undoable step
		const forth = [...d.from.keys()].map((id) => {
			const it = S.items.get(id);
			return { id, patch: { x: it.x, y: it.y, ...(d.z.has(id) ? { z: it.z } : {}) } };
		});
		S.undo.push({ back: [...d.from].map(([id, p]) => ({ id, patch: p })), forth });
		S.redo.length = 0;
		send(forth);
	} else if (d.kind === 'resize') {
		const it = S.items.get(d.id);
		const forth = [{ id: d.id, patch: it.type === 'frame' ? { w: it.w, h: it.h } : { w: it.w } }];
		S.undo.push({ back: [d.before], forth });
		S.redo.length = 0;
		send(forth);
	} else if (d.kind === 'marquee') {
		$('#marquee').hidden = true;
	} else if (d.kind === 'frame') {
		if (d.id) {
			const it = S.items.get(d.id);
			S.items.delete(d.id);
			unmount(d.id);
			if (it.w > 40 && it.h > 40) create(it, { edit: true });
		}
		setTool('select');
	} else if (d.kind === 'place') {
		if (S.tool === 'note') create({ type: 'note', text: '', x: Math.round(w.x - 130), y: Math.round(w.y - 24), w: 260 }, { edit: true });
		else create({ type: 'scene', title: '', x: Math.round(w.x - 200), y: Math.round(w.y - 130), w: 400 }, { edit: true });
		setTool('select');
	} else if (d.kind === 'link') {
		$('.draft', linksEl)?.remove();
		for (const c of S.els.values()) c.classList.remove('target');
		let to = d.to;
		const far = Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 24;
		if (!to && far) to = create({ type: 'note', text: '', x: Math.round(w.x - 130), y: Math.round(w.y - 24), w: 260 }, { edit: true });
		const dup = [...S.items.values()].some((l) => l.type === 'link' && l.from === d.from && l.to === to);
		if (to && !dup) create({ type: 'link', from: d.from, to }, { pick: false });
		if (S.tool === 'link') setTool('select');
	}
}
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);
stage.addEventListener('contextmenu', (e) => e.preventDefault());

stage.addEventListener('dblclick', (e) => {
	if (e.target.closest('textarea, input, button, .scrub, .rs, .port')) return;
	const id = idAt(e.target);
	const it = id ? S.items.get(id) : null;
	if (!it) {
		const w = toWorld(e.clientX, e.clientY);
		return void create({ type: 'note', text: '', x: Math.round(w.x - 130), y: Math.round(w.y - 24), w: 260 }, { edit: true });
	}
	if (it.type === 'scene') {
		if (e.target.closest('.title')) beginEdit(id);
		else if (e.target.closest('.desc') || (!it.code && !it.scene && !e.target.closest('.view'))) editDesc(id);
		else panel.open(id);
	} else if (it.type === 'frame') {
		if (e.target.closest('.label')) beginEdit(id);
	} else if (it.type === 'asset') {
		window.open(`/file?${q()}&path=${encodeURIComponent(it.path)}`, '_blank');
	} else beginEdit(id);
});

stage.addEventListener(
	'wheel',
	(e) => {
		if (e.target.closest('.side, textarea')) return;
		e.preventDefault();
		S.pointer = { x: e.clientX, y: e.clientY };
		cancelAnimationFrame(anim);
		// a wheel zooms, two fingers on a trackpad move (and pinch, which arrives as ctrl+wheel, zooms)
		const mouse = e.deltaMode === 1 || (e.deltaX === 0 && e.wheelDeltaY && Math.abs(e.wheelDeltaY) % 120 === 0);
		if (e.ctrlKey || e.metaKey || mouse) {
			const dy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY;
			zoomAt(e.clientX, e.clientY, S.view.k * Math.exp(-dy * (e.ctrlKey && !mouse ? 0.01 : 0.0016)));
		} else {
			setView({ k: S.view.k, x: S.view.x - e.deltaX, y: S.view.y - e.deltaY });
		}
	},
	{ passive: false },
);

// ================================================================ keys, tools

function setTool(t) {
	S.tool = t;
	stage.className = stage.className.replace(/\btool-\w+/g, '').trim();
	stage.classList.add('tool-' + t);
	for (const b of document.querySelectorAll('#tools [data-tool]')) b.classList.toggle('on', b.dataset.tool === t);
}
for (const b of document.querySelectorAll('#tools [data-tool]')) b.onclick = () => setTool(b.dataset.tool);
$('#open-drawer').onclick = () => drawer.toggle();

const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '');
function duplicate(items, dx = 32, dy = 32) {
	const map = new Map(items.filter((it) => it.type !== 'link').map((it) => [it.id, uid()]));
	let z = topZ();
	const ops = [];
	for (const it of items) {
		if (it.type === 'link') {
			if (map.has(it.from) && map.has(it.to)) ops.push({ id: uid(), patch: { ...it, id: undefined, from: map.get(it.from), to: map.get(it.to) } });
		} else {
			ops.push({ id: map.get(it.id), patch: { ...it, id: undefined, x: it.x + dx, y: it.y + dy, ...(it.type === 'frame' ? {} : { z: ++z }) } });
		}
	}
	commit(ops);
	select([...map.values()]);
}
const picked = () => {
	const ids = new Set(S.sel);
	const out = [...ids].map((id) => S.items.get(id)).filter(Boolean);
	for (const it of S.items.values()) if (it.type === 'link' && !ids.has(it.id) && ids.has(it.from) && ids.has(it.to)) out.push(it);
	return out;
};

addEventListener('keydown', (e) => {
	if (e.key === 'Escape') {
		closePops();
		if (typing()) return void document.activeElement.blur();
		if (S.tool !== 'select') return setTool('select');
		if (S.sel.size) return select([]);
		if (!$('#panel').hidden) return panel.close();
		if (!$('#drawer').hidden) return drawer.toggle(false);
		return;
	}
	if (typing()) return;
	const mod = e.metaKey || e.ctrlKey;
	const k = e.key.toLowerCase();
	if (mod && k === 'z') return e.preventDefault(), undo(e.shiftKey);
	if (mod && k === 'y') return e.preventDefault(), undo(true);
	if (mod && k === 'a') return e.preventDefault(), select([...S.items.keys()]);
	if (mod && k === 'd') return e.preventDefault(), duplicate(picked());
	if (mod) return;
	if (e.key === ' ') {
		e.preventDefault();
		if (!e.repeat) {
			spaceHeld = true;
			spaceUsed = false;
			stage.classList.add('space');
		}
		return;
	}
	if (e.key === 'Delete' || e.key === 'Backspace') return void (S.sel.size && remove([...S.sel]));
	if (e.key === 'Enter' && S.sel.size === 1) return e.preventDefault(), beginEdit([...S.sel][0]);
	if (e.key.startsWith('Arrow') && S.sel.size) {
		e.preventDefault();
		const n = e.shiftKey ? 32 : 8;
		const [dx, dy] = { ArrowLeft: [-n, 0], ArrowRight: [n, 0], ArrowUp: [0, -n], ArrowDown: [0, n] }[e.key];
		return commit([...S.sel].map((id) => S.items.get(id)).filter((it) => it.type !== 'link').map((it) => ({ id: it.id, patch: { x: it.x + dx, y: it.y + dy } })));
	}
	const tool = { v: 'select', n: 'note', s: 'scene', f: 'frame', l: 'link' }[k];
	if (tool) return setTool(tool);
	if (k === 'a') return drawer.toggle();
	if (k === '1') return fit();
	if (k === '2') return fit([...S.sel]);
	if (k === '0') return flyTo({ k: 1, x: innerWidth / 2 - ((innerWidth / 2 - S.view.x) / S.view.k), y: innerHeight / 2 - ((innerHeight / 2 - S.view.y) / S.view.k) });
	if (k === '?') return togglePop('#keys');
	if (k === 'm') return sound.mute();
	if (k === 'e') {
		const it = S.sel.size === 1 ? S.items.get([...S.sel][0]) : null;
		if (it?.type === 'scene') panel.id === it.id ? panel.close() : panel.open(it.id);
	}
});
let spaceUsed = false;
addEventListener('keyup', (e) => {
	if (e.key !== ' ' || !spaceHeld) return;
	spaceHeld = false;
	stage.classList.remove('space');
	// a tap of the space bar plays; held, it was moving the board
	if (spaceUsed || typing()) return;
	const scenes = [...S.sel].map((id) => players.get(id)).filter(Boolean);
	const on = !scenes.every((p) => p.latched);
	for (const p of scenes) p.latch(on);
});
stage.addEventListener('pointerdown', () => spaceHeld && (spaceUsed = true), true);
addEventListener('blur', () => {
	spaceHeld = false;
	stage.classList.remove('space');
});

const MARK = 'effects-board:';
addEventListener('copy', (e) => {
	if (typing() || !S.sel.size) return;
	e.clipboardData.setData('text/plain', MARK + JSON.stringify(picked()));
	e.preventDefault();
});
addEventListener('paste', (e) => {
	if (typing()) return;
	const at = toWorld(S.pointer.x, S.pointer.y);
	const files = [...(e.clipboardData?.files ?? [])];
	if (files.length) return void upload(files, at);
	const text = e.clipboardData?.getData('text/plain') ?? '';
	if (text.startsWith(MARK)) {
		try {
			const items = JSON.parse(text.slice(MARK.length));
			const cards = items.filter((it) => it.type !== 'link');
			const x0 = Math.min(...cards.map((it) => it.x)), y0 = Math.min(...cards.map((it) => it.y));
			return duplicate(items, Math.round(at.x - x0), Math.round(at.y - y0));
		} catch {}
	}
	if (text.trim()) create({ type: 'note', text: text.trim(), x: Math.round(at.x - 130), y: Math.round(at.y - 24), w: 260 });
});

// ================================================================ files

async function upload(files, at) {
	let i = 0;
	for (const f of files) {
		const name = f.name && f.name !== 'image.png' ? f.name : `pasted-${Date.now().toString(36)}.${(f.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg')}`;
		const r = await fetch(`/api/upload?${q()}&name=${encodeURIComponent(name)}`, { method: 'POST', body: f });
		const j = await r.json().catch(() => ({}));
		if (!r.ok) {
			toast(`${f.name || 'That'}: ${j.error ?? 'could not be saved'}`, { bad: true });
			continue;
		}
		addAsset(j, { x: at.x + i * 28, y: at.y + i * 28 });
		i++;
	}
}
async function addAsset(a, at) {
	let ar;
	if (a.kind === 'image') {
		const img = new Image();
		img.src = `/file?${q()}&path=${encodeURIComponent(a.path)}`;
		await img.decode().catch(() => {});
		if (img.naturalWidth) ar = +(img.naturalWidth / img.naturalHeight).toFixed(4);
	}
	const w = a.kind === 'audio' ? 300 : 320;
	create({ type: 'asset', path: a.path, kind: a.kind, ar, x: Math.round(at.x - w / 2), y: Math.round(at.y - 90), w });
}
// The project's scenes as cards in one row, in the order they play, under what is on the board.
async function layoutFilm() {
	const m = moduleFor('project', '');
	await m.promise;
	if (m.error) return void toast(S.pkg ? `${S.project} does not build yet.` : `${S.project} has no code yet.`, { bad: true });
	const info = m.info;
	const b = boundsOf(S.items.keys());
	const W = 400;
	const GAP = 64;
	const x0 = b ? b.x + 48 : 0;
	const y0 = b ? b.y + b.h + 180 : 0;
	const h = 35 + ((W - 12) * info.height) / info.width + 6;
	let z = topZ();
	const ops = [{ id: uid(), patch: { type: 'frame', title: info.name || S.project, x: x0 - 48, y: y0 - 64, w: info.scenes.length * (W + GAP) - GAP + 96, h: Math.round(h + 112) } }];
	let last = null;
	for (const [i, sc] of info.scenes.entries()) {
		const id = uid();
		ops.push({ id, patch: { type: 'scene', scene: sc.name, x: x0 + i * (W + GAP), y: y0, w: W, z: ++z } });
		if (last) ops.push({ id: uid(), patch: { type: 'link', from: last, to: id } });
		last = id;
	}
	commit(ops);
	const ids = ops.filter((o) => o.patch.type !== 'link').map((o) => o.id);
	select(ids.slice(1));
	requestAnimationFrame(() => requestAnimationFrame(() => fit(ids)));
}
function dropScene(name, at) {
	create({ type: 'scene', scene: name, x: Math.round(at.x - 200), y: Math.round(at.y - 130), w: 400 });
}

let dropHint = null;
addEventListener('dragover', (e) => {
	e.preventDefault();
	if (e.dataTransfer.types.includes('Files') && !dropHint) {
		dropHint = el('div', null, `Drop into ${S.project}/board`);
		dropHint.id = 'drop';
		document.body.append(dropHint);
	}
});
const endHint = () => {
	dropHint?.remove();
	dropHint = null;
};
addEventListener('dragleave', (e) => !e.relatedTarget && endHint());
addEventListener('drop', (e) => {
	e.preventDefault();
	endHint();
	const at = toWorld(e.clientX, e.clientY);
	const data = e.dataTransfer.getData('application/x-board');
	if (data) {
		const d = JSON.parse(data);
		return d.scene ? dropScene(d.scene, at) : addAsset(d, at);
	}
	if (e.dataTransfer.files.length) upload([...e.dataTransfer.files], at);
});

// ================================================================ drawer

const drawer = {
	tab: 'assets',
	assets: [],
	toggle(on) {
		const d = $('#drawer');
		d.hidden = on === undefined ? !d.hidden : !on;
		document.body.classList.toggle('drawer', !d.hidden);
		$('#open-drawer').classList.toggle('on', !d.hidden);
		if (!d.hidden) this.load();
	},
	async load() {
		this.assets = (await (await fetch(`/api/assets?${q()}`)).json()).assets;
		this.draw();
	},
	draw() {
		const list = $('#drawer-list');
		const find = $('#find').value.trim().toLowerCase();
		list.replaceChildren();
		for (const b of document.querySelectorAll('#drawer .tabs button')) b.classList.toggle('on', b.dataset.tab === this.tab);
		if (this.tab === 'scenes') return this.scenes(list, find);
		const groups = [['Pictures', (a) => a.kind === 'image' && !a.render], ['Video', (a) => a.kind === 'video' && !a.render], ['Sound', (a) => a.kind === 'audio'], ['Fonts', (a) => a.kind === 'font'], ['Rendered', (a) => a.render]];
		let any = false;
		for (const [title, test] of groups) {
			const items = this.assets.filter((a) => test(a) && (!find || a.path.toLowerCase().includes(find)));
			if (!items.length) continue;
			any = true;
			const g = el('div', 'group');
			g.append(el('span', null, title), el('span', null, items.length));
			const tiles = el('div', 'tiles');
			for (const a of items) {
				const t = el('div', 'tile');
				t.dataset.kind = a.kind;
				t.draggable = true;
				t.title = a.path;
				const th = el('div', 'thumb');
				if (a.kind === 'font') {
					const fam = 'tile-' + a.path.replace(/\W+/g, '-');
					new FontFace(fam, `url("/file?${q()}&path=${encodeURIComponent(a.path)}")`).load().then((f) => document.fonts.add(f), () => {});
					th.style.fontFamily = `"${fam}", var(--sans)`;
					th.textContent = 'Aa';
				} else {
					th.style.backgroundImage = `url("/thumb?${q()}&path=${encodeURIComponent(a.path)}")`;
				}
				t.append(th, el('div', 'nm', a.path.split('/').pop()));
				t.ondragstart = (e) => e.dataTransfer.setData('application/x-board', JSON.stringify(a));
				t.onclick = () => addAsset(a, toWorld(innerWidth / 2 + 150, innerHeight / 2));
				tiles.append(t);
			}
			list.append(g, tiles);
		}
		if (!any) list.append(el('div', 'hint', find ? 'Nothing by that name.' : `${S.project} has no pictures, videos, sounds or fonts yet. Drop files on the board to add some.`));
	},
	async scenes(list, find) {
		const m = moduleFor('project', '');
		list.append(el('div', 'hint', 'Building the project…'));
		await m.promise;
		if (this.tab !== 'scenes') return;
		list.replaceChildren();
		if (m.error) {
			const h = el('div', 'hint', S.pkg ? 'The project does not build:' : `${S.project} has no code yet. Scenes sketched on the board can become its first.`);
			if (S.pkg) h.append(el('pre', null, m.error.message));
			return void list.append(h);
		}
		const info = m.info;
		const g = el('div', 'group');
		g.append(el('span', null, info.name || S.project), el('span', null, `${info.duration.toFixed(1)} s`));
		list.append(g);
		const row = (name, label, time) => {
			if (find && !label.toLowerCase().includes(find)) return;
			const r = el('button', 'row');
			r.draggable = true;
			r.append(el('i'), el('b', null, label), el('small', null, time));
			r.ondragstart = (e) => e.dataTransfer.setData('application/x-board', JSON.stringify({ scene: name }));
			r.onclick = () => dropScene(name, toWorld(innerWidth / 2 + 150, innerHeight / 2));
			list.append(r);
		};
		const all = el('button', 'row act');
		all.append(el('i'), el('b', null, 'Lay them all out in a row'), el('small', null, `${info.scenes.length} scenes`));
		all.onclick = () => layoutFilm();
		if (!find) list.append(all);
		row('*', 'The whole film', `${info.width}×${info.height}`);
		for (const s of info.scenes) row(s.name, s.name, `${s.start.toFixed(1)} – ${(s.start + s.dur).toFixed(1)}`);
	},
};
$('#drawer [data-close]').onclick = () => drawer.toggle(false);
for (const b of document.querySelectorAll('#drawer .tabs button')) b.onclick = () => ((drawer.tab = b.dataset.tab), drawer.draw());
$('#find').oninput = () => drawer.draw();

// ================================================================ the scene panel

const KEYWORDS = new Set('package import proc struct enum union map dynamic if else for in do switch case return defer when break continue using distinct cast transmute auto_cast nil true false context or_else or_return not_in fallthrough foreign where bit_set matrix'.split(' '));
function highlight(code) {
	return code.replace(/(\/\/[^\n]*)|("(?:[^"\\\n]|\\.)*"|`[^`]*`|'(?:[^'\\\n]|\\.)*')|\b(0x[0-9a-fA-F_]+|\d[\d_]*\.?\d*(?:e[+-]?\d+)?)\b|\b([A-Za-z_]\w*)(?=\s*(\())?|[&<>]/g, (m, c, s, n, w, call) => {
		if (c) return `<span class="c">${esc(c)}</span>`;
		if (s) return `<span class="s">${esc(s)}</span>`;
		if (n) return `<span class="n">${n}</span>`;
		if (w) return KEYWORDS.has(w) ? `<span class="k">${w}</span>` : call ? `<span class="f">${w}</span>` : w;
		return esc(m);
	});
}

const panel = {
	id: null,
	open(id) {
		const it = S.items.get(id);
		if (!it || it.type !== 'scene') return;
		this.id = id;
		$('#panel').hidden = false;
		this.refresh();
		// the card being worked on stays in sight, beside the panel
		const r = S.els.get(id)?.getBoundingClientRect();
		if (r && r.right > $('#panel').getBoundingClientRect().left - 16) fit([id], { max: S.view.k });
	},
	close() {
		this.id = null;
		$('#panel').hidden = true;
	},
	status(mod) {
		const s = $('#panel .ms');
		if (s) s.textContent = `${mod.ms.toFixed(1)} ms a frame${mod.mode === 'inside' ? ' · inside ' + S.project : ''}`;
		const w = $('#panel .warn');
		if (w) w.textContent = mod.logs.join('\n');
		if (w) w.hidden = !mod.logs.length;
	},
	refresh(rebuild = false) {
		const it = S.items.get(this.id);
		const root = $('#panel');
		if (!it) return this.close();
		// typing must not be interrupted by its own echo
		if (!rebuild && root.dataset.id === it.id && root.contains(document.activeElement) && document.activeElement !== document.body) return this.sync(it);
		root.dataset.id = it.id;
		root.replaceChildren();
		const head = el('div', 'side-head');
		const title = el('input');
		title.value = it.title ?? '';
		title.placeholder = (it.scene === '*' ? 'The whole film' : it.scene) || 'Scene';
		title.spellcheck = false;
		title.onchange = () => commit([{ id: it.id, patch: { title: title.value.trim() } }]);
		const x = el('button', 'x');
		x.innerHTML = ICON.close;
		x.onclick = () => this.close();
		head.append(title, x);
		const what = el('input', 'what');
		what.value = it.text ?? '';
		what.placeholder = 'What happens in it';
		what.spellcheck = false;
		what.onchange = () => commit([{ id: it.id, patch: { text: what.value.trim() } }]);
		root.append(head, what);

		const kind = it.scene ? 'project' : it.code?.trim() ? 'code' : 'idea';
		const fields = el('div', 'fields');
		const seg = el('div', 'seg');
		for (const [k, label] of [['code', 'Sketch'], ['project', 'Project scene']]) {
			const b = el('button', k === kind ? 'on' : '', label);
			b.onclick = () => {
				if (k === kind) return;
				// a card keeps its sketch while it shows a scene of the project, and
				// remembers which scene that was (`of`) while it shows its sketch
				if (k === 'code') commit([{ id: it.id, patch: { code: it.code?.trim() ? it.code : STARTER(it.title), scene: null, of: it.scene ?? null, dur: it.dur ?? 3 } }]);
				else commit([{ id: it.id, patch: { scene: it.of ?? '*', of: null } }]);
				this.refresh(true);
			};
			seg.append(b);
		}
		fields.append(seg);
		root.append(fields);

		if (kind === 'project') return this.project(it, root, fields);
		if (kind === 'idea') {
			const p = el('div', 'plain');
			p.append(el('p', null, 'An idea without a picture yet. Write a sketch for it, point it at one of the project\'s scenes, or ask Claude to draw it.'));
			return void root.append(p);
		}

		const num = (label, key, def, step) => {
			const l = el('label', null, label);
			const i = el('input');
			i.type = 'number';
			i.step = step;
			i.min = key === 'dur' ? 0.1 : 0;
			i.value = it[key] ?? def;
			i.dataset.key = key;
			i.onchange = () => commit([{ id: it.id, patch: { [key]: Math.max(+i.min, parseFloat(i.value) || def) } }]);
			l.append(i);
			return l;
		};
		fields.append(num('length', 'dur', 3, 0.25));
		if (S.pkg) {
			fields.append(num('starts at', 'start', 0, 0.5));
			// its package line decides what it is compiled with
			const own = /^\s*package\s+(\w+)/m.exec(it.code)?.[1];
			const where = el('div', 'seg');
			for (const [pkg, label] of [['sketch', 'alone'], [S.pkg, 'inside ' + S.project]]) {
				const b = el('button', (own === S.pkg) === (pkg === S.pkg) ? 'on' : '', label);
				b.title = pkg === S.pkg ? `Compiled with ${S.project}'s files: its helpers, colors and fonts are in scope, and its master and overlay are drawn` : 'Compiled by itself';
				b.onclick = () => {
					commit([{ id: it.id, patch: { code: it.code.replace(/^(\s*package\s+)\w+/m, `$1${pkg}`) } }]);
					this.refresh(true);
				};
				where.append(b);
			}
			fields.append(where);
		}

		const ed = this.editor(root, it.code, () => {
			clearTimeout(timer);
			timer = setTimeout(push, 500);
		});
		const ta = ed.ta;
		ed.note.textContent = 'saved as you type';
		let timer = 0;
		let first = null;
		const push = () => {
			clearTimeout(timer);
			timer = 0;
			const cur = S.items.get(it.id);
			if (!cur || cur.code === ta.value) return;
			// one undo step for a spell of typing
			first ??= cur.code;
			applyLocal([{ id: it.id, patch: { code: ta.value } }]);
			send([{ id: it.id, patch: { code: ta.value } }]);
			this.sync(S.items.get(it.id));
		};
		ta.onblur = () => {
			push();
			if (first !== null && first !== ta.value) {
				S.undo.push({ back: [{ id: it.id, patch: { code: first } }], forth: [{ id: it.id, patch: { code: ta.value } }] });
				S.redo.length = 0;
			}
			first = null;
		};
		this.sync(it);
	},
	// A code editor at the end of `root`: a textarea over its highlighted copy,
	// then the compiler's and fx's complaints, then a line of status.
	editor(root, code, changed) {
		const ed = el('div', 'editor');
		const pre = el('pre');
		const ta = el('textarea');
		ta.spellcheck = false;
		const show = (text) => {
			ta.value = text;
			pre.innerHTML = highlight(text) + '\n';
		};
		show(code);
		ed.append(pre, ta);
		const log = el('div', 'log');
		log.hidden = true;
		const warn = el('div', 'log warn');
		warn.hidden = true;
		const foot = el('div', 'foot');
		const note = el('span');
		foot.append(el('span', 'ms', ''), note);
		root.append(ed, log, warn, foot);
		ta.oninput = () => {
			pre.innerHTML = highlight(ta.value) + '\n';
			changed();
		};
		ta.onscroll = () => ((pre.scrollTop = ta.scrollTop), (pre.scrollLeft = ta.scrollLeft));
		ta.onkeydown = (e) => {
			e.stopPropagation();
			if (e.key === 'Escape') return ta.blur();
			if (e.key === 'Tab') {
				e.preventDefault();
				document.execCommand('insertText', false, '\t');
			} else if (e.key === 'Enter') {
				// keep the line's indentation
				e.preventDefault();
				const line = ta.value.slice(ta.value.lastIndexOf('\n', ta.selectionStart - 1) + 1, ta.selectionStart);
				const open = /[{(\[]\s*$/.test(line) ? '\t' : '';
				document.execCommand('insertText', false, '\n' + /^\s*/.exec(line)[0] + open);
			}
		};
		return { ed, ta, log, warn, note, show };
	},
	// What changes without the panel being rebuilt: the build's verdict, and code changed elsewhere.
	sync(it) {
		const root = $('#panel');
		if (it.scene) return this.src?.sync();
		const ta = $('textarea', root);
		if (ta && document.activeElement !== ta && ta.value !== it.code && typeof it.code === 'string') {
			ta.value = it.code;
			$('pre', root).innerHTML = highlight(it.code) + '\n';
		}
		for (const i of root.querySelectorAll('.fields input[data-key]')) if (document.activeElement !== i) i.value = it[i.dataset.key] ?? i.value;
		const log = $('.log:not(.warn)', root);
		if (!log || !it.code?.trim()) return;
		const m = moduleFor('item:' + it.id, 'item=' + it.id);
		m.promise.then(() => {
			if (this.id !== it.id || mods.get('item:' + it.id) !== m) return;
			log.hidden = !m.error;
			log.textContent = m.error?.message ?? '';
			if (m.info) this.status(m);
		});
	},
	// A scene of the project: the procedure that draws it, out of the project's
	// own file. Typing here writes to that file, and every card that plays the
	// project follows.
	project(it, root, fields) {
		const pick = el('select');
		pick.append(new Option('The whole film', '*'));
		if (it.scene !== '*') pick.append(new Option(it.scene, it.scene));
		pick.value = it.scene;
		pick.onchange = () => {
			commit([{ id: it.id, patch: { scene: pick.value } }]);
			this.refresh(true);
		};
		fields.append(pick);
		const where = el('div', 'where', 'Looking for its code…');
		root.append(where);
		let timer = 0;
		let saved = null; // the procedure as the file holds it
		const ed = this.editor(root, '', () => {
			clearTimeout(timer);
			timer = setTimeout(write, 700);
		});
		ed.ed.hidden = true;
		const url = `/api/source?${q()}&scene=${encodeURIComponent(it.scene)}`;
		const live = () => this.id === it.id && root.contains(ed.ed);
		const took = (src) => {
			saved = src.code;
			where.textContent = `${S.project}/${src.file} · line ${src.line}`;
			ed.note.textContent = `written to ${src.file} as you type`;
			ed.ed.hidden = false;
		};
		const read = async () => {
			const src = await fetch(url).then((r) => r.json()).catch(() => ({ error: 'unreachable' }));
			if (!live() || document.activeElement === ed.ta) return;
			if (src.error) {
				where.textContent = `Its code could not be found: ${S.project} does not list its scenes as a plain table of { name, draw }.`;
				ed.ed.hidden = true;
				return;
			}
			if (src.code !== saved) ed.show(src.code);
			took(src);
		};
		const write = async () => {
			clearTimeout(timer);
			timer = 0;
			if (saved === null || ed.ta.value.replace(/\n+$/, '') === saved || !ed.ta.value.trim()) return;
			const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ was: saved, code: ed.ta.value }) });
			const src = await r.json().catch(() => ({}));
			if (!live()) return;
			if (r.ok) return took(src);
			if (src.error === 'changed') {
				// someone else wrote the file meanwhile: theirs is on disk, yours stays here to copy from
				toast(`${src.file} changed on disk. Your text is still in the editor; it was not written.`, { bad: true });
				saved = src.code;
			} else toast('That could not be written to the project.', { bad: true });
		};
		ed.ta.onblur = write;
		const verdict = () => {
			const m = moduleFor('project', '');
			m.promise.then(() => {
				if (!live() || mods.get('project') !== m) return;
				ed.log.hidden = !m.error;
				ed.log.textContent = m.error?.message ?? '';
				if (!m.info) return;
				this.status(m);
				if (pick.options.length < 3) {
					pick.replaceChildren(new Option('The whole film', '*'), ...m.info.scenes.map((s) => new Option(`${s.name}  ·  ${s.start.toFixed(1)} s`, s.name)));
					pick.value = it.scene;
				}
			});
		};
		this.src = { sync: () => (read(), verdict()) };
		this.src.sync();
	},
};

// ================================================================ Claude, toasts, menus

function toast(text, { bad = false, stay = false, go = null } = {}) {
	const t = el('div', 'toast' + (bad ? ' bad' : '') + (go ? ' go' : ''));
	t.append(el('i'), el('span', null, text));
	if (go) t.onclick = () => (go(), t.remove());
	$('#toasts').append(t);
	if (!stay) setTimeout(() => t.remove(), go ? 9000 : 4200);
	return t;
}
function flash(ids) {
	for (const id of ids) {
		const e = S.els.get(id);
		if (!e) continue;
		e.classList.remove('flash');
		void e.offsetWidth;
		e.classList.add('flash');
	}
}
let claudeTimer = 0;
function claudeHere() {
	$('#claude').hidden = false;
	clearTimeout(claudeTimer);
	claudeTimer = setTimeout(() => ($('#claude').hidden = true), 6000);
}
function claudeDid(ops, before) {
	claudeHere();
	const cards = ops.filter((o) => (o.patch ? S.items.get(o.id)?.type !== 'link' : true));
	const added = cards.filter((o) => o.patch && !before.has(o.id)).map((o) => o.id);
	const changed = cards.filter((o) => o.patch && before.has(o.id)).map((o) => o.id);
	const removed = cards.filter((o) => !o.patch).length;
	const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
	const said = [added.length && `added ${n(added.length, 'card')}`, changed.length && `changed ${n(changed.length, 'card')}`, removed && `removed ${n(removed, 'card')}`].filter(Boolean).join(', ');
	const ids = [...added, ...changed];
	requestAnimationFrame(() => flash(ids));
	if (said) toast(`Claude ${said}`, { go: ids.length ? () => (fit(ids), flash(ids)) : null });
	if (panel.id && changed.includes(panel.id)) panel.refresh();
}
function present({ ids, play }) {
	claudeHere();
	// cards made a moment ago have not been measured yet
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			fit(ids);
			flash(ids?.length ? ids : []);
			if (play) for (const id of ids ?? []) players.get(id)?.latch(true);
		}),
	);
}

function closePops() {
	$('#menu').hidden = true;
	$('#keys').hidden = true;
}
function togglePop(sel) {
	const p = $(sel);
	const was = p.hidden;
	closePops();
	p.hidden = !was;
}
$('#help').onclick = (e) => (e.stopPropagation(), togglePop('#keys'));
$('#zoom').onclick = () => fit();
$('#sound').onclick = () => sound.mute();
sound.onchange = () => {
	const b = $('#sound');
	const there = sound.state === 'ready' || sound.state === 'loading';
	b.innerHTML = sound.muted || !there ? ICON.quiet : ICON.sound;
	b.classList.toggle('off', sound.muted || !there);
	b.title =
		sound.state === 'none' ? `${S.project} has no sounds`
		: sound.state === 'off' ? `No sound: ${sound.why.trim().split('\n')[0]}`
		: sound.muted ? 'Sound is off (M)'
		: 'Scenes you set playing are heard (M)';
};
sound.onchange();
$('#project').onclick = async (e) => {
	e.stopPropagation();
	const menu = $('#menu');
	if (!menu.hidden) return closePops();
	const { projects } = await (await fetch('/api/projects')).json();
	menu.replaceChildren();
	for (const p of projects) {
		const b = el('button', p.name === S.project ? 'on' : '');
		b.append(el('span', null, p.name), el('small', null, p.items ? `${p.items} card${p.items === 1 ? '' : 's'}` : p.code ? 'no board yet' : 'empty'));
		b.onclick = () => go(p.name);
		menu.append(b);
	}
	menu.append(el('hr'));
	const input = el('input');
	input.placeholder = 'New project…';
	input.spellcheck = false;
	input.onkeydown = async (ev) => {
		ev.stopPropagation();
		if (ev.key !== 'Enter' || !input.value.trim()) return;
		const name = input.value.trim().replace(/\s+/g, '-');
		const r = await fetch('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
		if (r.ok) go(name);
		else toast((await r.json()).error, { bad: true });
	};
	menu.append(input);
	closePops();
	menu.hidden = false;
};
for (const p of document.querySelectorAll('.pop')) p.addEventListener('pointerdown', (e) => e.stopPropagation());
addEventListener('pointerdown', (e) => !e.target.closest('.pop, #project, #help') && closePops());
function go(name) {
	location.hash = name;
	location.reload();
}
addEventListener('hashchange', () => decodeURIComponent(location.hash.slice(1)) !== S.project && location.reload());
addEventListener('resize', () => wake());

// ================================================================ start

async function main() {
	const { projects, default: def } = await (await fetch('/api/projects')).json();
	const asked = decodeURIComponent(location.hash.slice(1));
	S.project = projects.find((p) => p.name === asked)?.name ?? def ?? projects.find((p) => p.items)?.name ?? projects[0]?.name ?? null;
	setTool('select');
	if (!S.project) {
		$('#project-name').textContent = 'no project';
		$('#empty').hidden = false;
		$('#empty').innerHTML = '<p class="empty-title">No projects yet.</p><p>Name one in the menu at the top left to start its board.</p>';
		return;
	}
	if (asked !== S.project) history.replaceState(null, '', '#' + S.project);
	$('#project-name').textContent = S.project;
	document.title = `${S.project} · board`;
	await loadBoard();
	sound.use(S.project);
	$('#lay-out').hidden = !S.pkg;
	$('#lay-out').onclick = () => layoutFilm();
	await document.fonts.ready;
	let saved = null;
	try {
		saved = JSON.parse(localStorage.getItem('board:view:' + S.project));
	} catch {}
	if (saved && Number.isFinite(saved.k)) setView(saved);
	else fit(null, { fly: false });
	listen();
}
main();
