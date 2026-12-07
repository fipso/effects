// The film's sound on the board. The server mixes it the way the renderer
// does (GET /api/mix: every Sound of the video, on the video's timeline), and
// here the part under a scene plays while its card does: one card at a time,
// the one last set playing with its button or the space bar. That card's
// picture follows the sound's clock, so the two stay together. Cards that
// play because the pointer rests on them stay silent.
//
// A card hands itself over as { win: { start, dur }, t, voiced(), heard(on) }:
// its place on the timeline, where it is in it, whether the film's sound
// belongs under it at all, and a way to tell it that it is heard.

let project = null;
let hash = '';
let buffer = null; // the whole film's mix
let loading = false;
let again = false;
let ctx = null;
let voice = null; // what sounds now: { node, gain, buffer, start, dur, from, base, owner }

export const sound = {
	owner: null,
	muted: localStorage.getItem('board:muted') === '1',
	// 'loading', 'ready', 'none' (the film has no sounds) or 'off' (it could not be mixed: see why)
	state: 'loading',
	why: '',
	onchange: null,

	// The project whose film is heard from now on.
	use(name) {
		project = name;
		hash = '';
		buffer = null;
		halt();
		this.refresh();
	},

	// The project's files changed: fetch the mix again if it is another one.
	async refresh() {
		if (!project) return;
		if (loading) return void (again = true);
		loading = true;
		const set = (state, why = '') => {
			this.state = state;
			this.why = why;
			this.onchange?.();
		};
		const p = project;
		try {
			const r = await fetch(`/api/mix?project=${encodeURIComponent(p)}${hash ? '&have=' + hash : ''}`);
			if (p !== project) return;
			if (r.status === 204) {
				if (r.headers.get('x-mix') === 'none') (buffer = null), (hash = ''), halt(), set('none');
				else set('ready');
			} else if (!r.ok) {
				// what was mixed before stays, while the code is being fixed
				const j = await r.json().catch(() => ({}));
				if (!buffer) set('off', j.log ?? `the mix failed (${r.status})`);
			} else {
				const got = r.headers.get('x-mix') ?? '';
				// decoding needs no running context, so it can be ready before the first click
				const b = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(await r.arrayBuffer());
				if (p !== project) return;
				buffer = b;
				hash = got;
				set('ready'); // keep() starts the new one under the card that plays
			}
		} catch (e) {
			if (!buffer) set('off', String(e?.message ?? e));
		} finally {
			loading = false;
			if (again) (again = false), this.refresh();
		}
	},

	// From a click or a key press: browsers let sound start only then.
	play(owner) {
		if (this.owner !== owner) halt();
		this.owner = owner;
		wakeUp();
	},
	stop(owner) {
		if (this.owner !== owner) return;
		this.owner = null;
		halt();
	},
	mute(on = !this.muted) {
		this.muted = on;
		localStorage.setItem('board:muted', on ? '1' : '0');
		if (on) halt();
		else wakeUp();
		this.onchange?.();
	},

	// Called for every frame of the card that is heard: starts its sound when
	// there is one to start (the mix arrived, the scene's length changed, the
	// sound was switched back on), and stops it when there is none.
	keep() {
		const o = this.owner;
		if (!o) return;
		const want = buffer && !this.muted && o.voiced();
		if (voice && (!want || voice.buffer !== buffer || voice.start !== o.win.start || voice.dur !== o.win.dur)) halt();
		if (!want || voice || !ctx || ctx.state !== 'running' || !(o.win.dur > 0)) return;
		// the scene's stretch of the mix, cut out so that it loops exactly
		const { start, dur } = o.win;
		const rate = buffer.sampleRate;
		const n = Math.max(1, Math.round(dur * rate));
		const at = Math.round(start * rate);
		const cut = ctx.createBuffer(buffer.numberOfChannels, n, rate);
		for (let c = 0; c < buffer.numberOfChannels; c++) {
			const all = buffer.getChannelData(c);
			const a = Math.min(all.length, Math.max(0, at));
			const b = Math.min(all.length, Math.max(0, at + n));
			if (b > a) cut.copyToChannel(all.subarray(a, b), c, a - at);
		}
		const node = ctx.createBufferSource();
		node.buffer = cut;
		node.loop = true;
		const gain = ctx.createGain();
		const when = ctx.currentTime + 0.03;
		const from = Math.min(Math.max(o.t ?? 0, 0), Math.max(0, dur - 0.005));
		gain.gain.setValueAtTime(0, when);
		gain.gain.linearRampToValueAtTime(1, when + 0.02);
		node.connect(gain).connect(ctx.destination);
		node.start(when, from);
		voice = { node, gain, buffer, start, dur, from, base: when - from, owner: o };
		o.heard?.(true);
	},

	// Where in its scene the heard card is, by the sound's clock (null: not heard).
	time() {
		if (!voice || ctx.state !== 'running') return null;
		const e = ctx.currentTime - (ctx.outputLatency || 0) - voice.base;
		return e <= voice.from ? voice.from : e % voice.dur;
	},
};

function wakeUp() {
	if (sound.muted || !sound.owner) return;
	try {
		ctx ??= new AudioContext({ latencyHint: 'interactive' });
	} catch {
		return;
	}
	if (ctx.state !== 'running' && !document.hidden) ctx.resume().catch(() => {});
}

function halt() {
	if (!voice) return;
	const { node, gain, owner } = voice;
	voice = null;
	owner.heard?.(false);
	try {
		// let it out over a few milliseconds: a cut wave clicks
		gain.gain.cancelScheduledValues(ctx.currentTime);
		gain.gain.setTargetAtTime(0, ctx.currentTime, 0.008);
		node.stop(ctx.currentTime + 0.06);
	} catch {}
}

// A hidden tab draws nothing: its sound waits with it.
document.addEventListener('visibilitychange', () => {
	if (!ctx) return;
	if (document.hidden) ctx.suspend().catch(() => {});
	else if (sound.owner && !sound.muted) ctx.resume().catch(() => {});
});
