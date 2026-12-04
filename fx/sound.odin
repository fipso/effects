// What sound is made of here, on every platform: the mix's format, a Sound
// on the timeline, the filters the mixer and the synths share. Decoding,
// mixing and analysis are in audio.odin (not in the browser build).
package fx

import "core:math"

RATE :: 48000 // the mix: stereo f32 at 48 kHz

Sample :: [2]f32

// Fills out with sound (stereo at RATE); its length is the sound's.
Generator :: #type proc(out: []Sample)

Sound :: struct {
	name:     string, // shown in the editor; the key in timing.json when moved there
	file:     string, // relative to the project
	gen:      Generator, // or samples made by code (fx.whoosh, fx.boom …), dur long
	at:       f32, // video time where it starts
	from:     f32, // seconds into the file where playing starts
	dur:      f32, // how long it plays, in video time; 0 = until the file ends
	loop:     bool, // start over at the end of the file (and play to the video's end when dur is 0)
	volume:   Maybe(f32), // gain, 1 = unchanged
	pan:      f32, // -1 left … 1 right
	fade_in:  f32, // seconds
	fade_out: f32,
	speed:    f32, // playback rate, 0 = 1; changes the pitch like tape unless stretch
	stretch:  bool, // keep the pitch when speed ≠ 1
	reverse:  bool, // play the file backwards (from then counts from the file's end)
	lowpass:  f32, // Hz, 0 = off
	highpass: f32, // Hz, 0 = off
	// Automation, read every few milliseconds at video time t; nil = none.
	gain:     proc(t: f32) -> f32, // volume multiplier: ducking, swells, gaps
	rate:     proc(t: f32) -> f32, // speed multiplier: tape stops, slow-downs
	cutoff:   proc(t: f32) -> f32, // low-pass cutoff in Hz, 0 = open: muffled until the drop
}

// Leaves the signal alone below 0.8 and bends it smoothly under 0.89
// (-1 dBFS) above, leaving room for the AAC encoder's overshoot.
soft_clip :: proc(x: f32) -> f32 {
	KNEE :: 0.8
	ROOM :: 0.09
	a := abs(x)
	if a <= KNEE do return x
	y := KNEE + ROOM * math.tanh((a - KNEE) / ROOM)
	return x < 0 ? -y : y
}

// ---------------------------------------------------------------- filters

// RBJ biquad, transposed direct form II, stereo.
Biquad :: struct {
	b0, b1, b2, a1, a2: f32,
	z1, z2:             Sample,
	on:                 bool,
}

Filter :: enum {
	Low,
	High,
	Band, // constant 0 dB peak
}

// Sets the filter's response keeping its state (so it can sweep); hz <= 0
// or near Nyquist turns it off.
biquad_set :: proc(q: ^Biquad, kind: Filter, hz: f32, Q: f32 = 0.7071) {
	if hz <= 0 || hz >= RATE * 0.45 {
		q.on = false
		return
	}
	w := 2 * math.PI * hz / RATE
	cw, sw := math.cos(w), math.sin(w)
	alpha := sw / (2 * Q)
	a0 := 1 + alpha
	switch kind {
	case .Low:
		q.b0, q.b1, q.b2 = (1 - cw) / 2, 1 - cw, (1 - cw) / 2
	case .High:
		q.b0, q.b1, q.b2 = (1 + cw) / 2, -(1 + cw), (1 + cw) / 2
	case .Band:
		q.b0, q.b1, q.b2 = alpha, 0, -alpha
	}
	q.b0 /= a0
	q.b1 /= a0
	q.b2 /= a0
	q.a1 = -2 * cw / a0
	q.a2 = (1 - alpha) / a0
	q.on = true
}

biquad_run :: proc(q: ^Biquad, x: Sample) -> Sample {
	y := q.b0 * x + q.z1
	q.z1 = q.b1 * x - q.a1 * y + q.z2
	q.z2 = q.b2 * x - q.a2 * y
	return y
}

// ---------------------------------------------------------------- analysis

HOP :: 480 // analysis frames are 10 ms

Band :: enum {
	Bass, // kicks and 808s (below ~120 Hz)
	Full,
	High, // snares, claps, hats (above ~5 kHz)
}

Onset :: struct {
	t:        f32, // seconds into the file
	strength: f32, // how sharp the attack is (jump in log energy; drops: energy ratio)
	level:    f32, // loudness right after it, 0..1 of the file's loudest
}
