// The README's header, drawn by effects: the site's [effects] mark, and a
// timeline on which one shape is drawn at every fifth frame of its motion,
// so the frames trace the curve they are a function of.
//
//   build/effects still assets/readme/header 1.3 --scale 2
//   cp assets/readme/header/.effects/stills/0001.30.png assets/readme/header.png
package header

import "core:fmt"
import "core:math"
import fx "effects:fx"
import sk "effects:sk"

@(export)
effects_video :: proc() -> ^fx.Video {
	return fx.video(
		{
			name = "header",
			width = W,
			height = H,
			fps = 60,
			background = 0x00111110, // transparent, so the card's corners can be round
			scenes = SCENES[:],
		},
	)
}

SCENES := [?]fx.Scene{{name = "header", start = 0, dur = LENGTH, draw = header}}

W :: 1280
H :: 320
LENGTH :: 2.0 // seconds on the ruler

BG : fx.Color : 0xff111110
RAISED : fx.Color : 0xff171714
LINE : fx.Color : 0xff2c2b27
TX : fx.Color : 0xfff2f0e6
MUT : fx.Color : 0xffb9b7ae
SUB : fx.Color : 0xff8f8d85
ACC : fx.Color : 0xffdd5b3e

LANE :: fx.Rect{584, 48, 632, 224}
X0 :: LANE.x + 32
X1 :: LANE.x + LANE.w - 32
RULER_B :: LANE.y + 34 // bottom of the ruler
WAVE_T :: LANE.y + LANE.h - 46 // top of the audio lane
Y_REST :: WAVE_T - 24 // the motion's value 0
Y_DONE :: RULER_B + 50 // and 1

// The one function of time everything on the right is drawn from: a value
// that springs from 0 to 1, overshooting once.
value :: proc(t: f32) -> f32 {return fx.spring(fx.prog(t, 0.15, 1.85), 1.25, 0.32)}

x_of :: proc(t: f32) -> f32 {return X0 + (X1 - X0) * t / LENGTH}
y_of :: proc(t: f32) -> f32 {return fx.lerp(Y_REST, Y_DONE, value(t))}

header :: proc(s: fx.Shot) {
	fx.rrect({0, 0, W, H}, 18, BG)
	fx.border({0.5, 0.5, W - 1, H - 1}, LINE, 1, 18)
	mark()
	timeline(s.t)
}

mark :: proc() {
	x: f32 = 64
	fx.text("Skia · Odin · ffmpeg", x, 76, fx.caps(12, 0.16), SUB)
	size: f32 = 88
	base: f32 = 180
	// the site's mark, with the brackets pulled in: JetBrains Mono centers
	// them in a wide cell, which reads as a gap this large
	bracket := fx.Font{family = "JBM", size = size, weight = 500}
	word := fx.Font{family = "SG", size = size, weight = 700, tracking = -0.03}
	pull := 0.09 * size
	r := fx.text_baseline("[", x - 2, base, bracket, ACC)
	r = fx.text_baseline("effects", r.x + r.w - pull, base, word, TX)
	fx.text_baseline("]", r.x + r.w - pull + 4, base, bracket, ACC)
	fx.text("Video as code. Every frame is a", x, 204, fx.sans(20, 400), MUT)
	fx.text("function of time, drawn with Skia.", x, 230, fx.sans(20, 400), MUT)
}

timeline :: proc(t: f32) {
	fx.rrect(LANE, 12, RAISED)
	fx.border(LANE, LINE, 1, 12)
	fx.hline(LANE.x, RULER_B, LANE.w, LINE)
	fx.hline(LANE.x, WAVE_T, LANE.w, LINE)

	now := t
	px := x_of(now)

	// ruler: a tick every 0.05 s, labels on the half seconds
	for i in 0 ..= 40 { // LENGTH / 0.05
		tt := f32(i) * 0.05
		x := x_of(tt)
		major := i % 10 == 0
		h: f32 = major ? 10 : (i % 5 == 0 ? 6 : 3)
		fx.vline(x, RULER_B - h, h, fx.alpha(SUB, major ? 0.9 : 0.5))
		if major && abs(x - px) > 70 {
			fx.text(fmt.tprintf("%.1f", tt), x + 4, LANE.y + 8, fx.mono(11), SUB)
		}
	}

	// the audio lane: a kick on every quarter second
	for x := X0; x <= X1; x += 4 {
		tt := LENGTH * (x - X0) / (X1 - X0)
		since := tt - math.floor(tt / 0.25) * 0.25
		env := 0.22 + 0.78 * math.exp(-since * 14)
		a := env * (0.55 + 0.45 * fx.hash01(7, int(x)))
		hh := a * 15
		c := fx.alpha(SUB, x <= px ? 0.85 : 0.3)
		fx.rect({x, WAVE_T + 23 - hh, 2, hh * 2}, c)
	}

	// the curve, solid where it has been drawn, dashed ahead of the playhead
	curve :: proc(a, b: f32, p: sk.Paint) {
		path := sk.path_new()
		defer sk.path_free(path)
		n := 160
		for i in 0 ..= n {
			tt := fx.lerp(a, b, f32(i) / f32(n))
			if i == 0 do sk.path_move_to(path, x_of(tt), y_of(tt))
			else do sk.path_line_to(path, x_of(tt), y_of(tt))
		}
		fx.draw_path(path, p)
	}
	curve(0, now, fx.stroke(fx.alpha(TX, 0.22), 1.5))
	ahead := fx.stroke(fx.alpha(TX, 0.18), 1.5)
	ahead.dash = {3, 6}
	curve(now, LENGTH, ahead)

	// the shape at every fifth frame up to now
	step: f32 = 5.0 / 60
	frames := int(now / step)
	for k in 0 ..< frames {
		tt := f32(k) * step
		a := 0.12 + 0.55 * math.pow(f32(k + 1) / f32(frames), 1.6)
		square(tt, fx.stroke(fx.alpha(TX, a), 1.25))
	}

	// the playhead and the frame it is drawing
	if fx.group({glow = fx.glow(14, 1.1, 0.25)}) {
		fx.vline(px - 0.75, LANE.y + 1, LANE.h - 2, fx.alpha(ACC, 0.9), 1.5)
		head := sk.path_new()
		defer sk.path_free(head)
		sk.path_move_to(head, px - 7, LANE.y + 1)
		sk.path_line_to(head, px + 7, LANE.y + 1)
		sk.path_line_to(head, px, LANE.y + 11)
		sk.path_close(head)
		fx.draw_path(head, fx.fill(ACC))
		square(now, fx.fill(ACC))
	}
	fx.text(fmt.tprintf("t = %.2f s", now), px + 10, LANE.y + 8, fx.mono(11, 500), ACC)
}

square :: proc(t: f32, p: sk.Paint) {
	c := fx.Vec2{x_of(t), y_of(t)}
	size: f32 = 26
	if fx.group({rot = 90 * value(t), origin = c}) {
		fx.rrect_paint({c.x - size / 2, c.y - size / 2, size, size}, 6, p)
	}
}
