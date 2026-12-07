// shim/sk.h on CanvasKit: the C ABI the fx library draws through, implemented
// in JavaScript so fx compiled to WebAssembly (js_wasm32) runs in a browser
// (and in Node). The board draws its scenes with it; effects-website carries
// a copy as src/runtime/skshim.js. Semantics follow shim/sk.cpp; where CanvasKit has
// no equivalent (runtime-shader image filters, trim path effects, painting a
// laid-out paragraph with any paint) the comments say what is done instead.

const dec = new TextDecoder();

export function createSk(CK, opts = {}) {
	const files = opts.files ?? new Map(); // path -> Uint8Array (fonts, images)
	const log = opts.log ?? ((s, err) => (err ? console.error(s) : console.log(s)));
	let mem = null; // WebAssembly.Memory, set by attach()
	let rootSurface = null;

	// ---- handles
	const objs = [null];
	const freeIds = [];
	const put = (o) => {
		const i = freeIds.length ? freeIds.pop() : objs.length;
		objs[i] = o;
		return i;
	};
	const drop = (i) => {
		objs[i] = null;
		freeIds.push(i);
	};

	// ---- memory
	let view = null;
	const dv = () => (view && view.buffer === mem.buffer ? view : (view = new DataView(mem.buffer)));
	const f32 = (p) => dv().getFloat32(p, true);
	const i32 = (p) => dv().getInt32(p, true);
	const u32 = (p) => dv().getUint32(p, true);
	const floats = (p, n) => {
		const out = new Float32Array(n);
		const d = dv();
		for (let i = 0; i < n; i++) out[i] = d.getFloat32(p + i * 4, true);
		return out;
	};
	const bytes = (p, n) => new Uint8Array(mem.buffer, p, n);
	const str = (p, n) => dec.decode(bytes(p, n));
	const cstr = (p) => {
		if (!p) return null;
		const b = new Uint8Array(mem.buffer);
		let e = p;
		while (b[e]) e++;
		return dec.decode(b.subarray(p, e));
	};
	const latin = (p, n) => {
		const b = bytes(p, n);
		let s = '';
		for (let i = 0; i < n; i++) s += String.fromCharCode(b[i]);
		return s;
	};

	// ---- enums
	const BLEND = [
		'Clear', 'Src', 'Dst', 'SrcOver', 'DstOver', 'SrcIn', 'DstIn', 'SrcOut', 'DstOut', 'SrcATop', 'DstATop', 'Xor',
		'Plus', 'Modulate', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn', 'HardLight', 'SoftLight',
		'Difference', 'Exclusion', 'Multiply', 'Hue', 'Saturation', 'Color', 'Luminosity',
	].map((n) => CK.BlendMode[n]);
	const WEIGHT = ['Invisible', 'Thin', 'ExtraLight', 'Light', 'Normal', 'Medium', 'SemiBold', 'Bold', 'ExtraBold', 'Black', 'ExtraBlack'].map(
		(n) => CK.FontWeight[n],
	);
	const INFO = (w, h) => ({ width: w, height: h, colorType: CK.ColorType.RGBA_8888, alphaType: CK.AlphaType.Premul, colorSpace: CK.ColorSpace.SRGB });
	const rect = (x, y, w, h) => CK.XYWHRect(x, y, w, h);

	// ---- canvases
	// A target is what an sk_canvas handle names. Its save stack is kept here
	// rather than in Skia, because a layer with an SkSL filter is drawn into
	// an offscreen surface (see save_layer) and saves made meanwhile land on
	// that surface's canvas.
	const makeSurface = (w, h) => {
		w = Math.max(1, Math.round(w));
		h = Math.max(1, Math.round(h));
		const s = opts.makeSurface ? opts.makeSurface(w, h) : rootSurface ? rootSurface.makeSurface(INFO(w, h)) : null;
		return s ?? CK.MakeSurface(w, h);
	};
	const target = (surface) => put({ surface, w: surface.width(), h: surface.height(), stack: [surface.getCanvas()], saves: [] });
	const cur = (c) => {
		const t = objs[c];
		return t.stack[t.stack.length - 1];
	};

	// "w×h" -> spare offscreen surfaces. A Map keeps the order its keys were
	// last used in, so when a page draws at many sizes the stalest go first.
	const pool = new Map();
	const POOL_SIZES = 6;
	const acquire = (w, h) => {
		const list = pool.get(w + 'x' + h);
		const s = list?.pop() ?? makeSurface(w, h);
		const cv = s.getCanvas();
		cv.restoreToCount(1);
		cv.save();
		cv.clear(CK.TRANSPARENT);
		return s;
	};
	const release = (s) => {
		s.getCanvas().restoreToCount(1);
		const k = s.width() + 'x' + s.height();
		const list = pool.get(k) ?? [];
		pool.delete(k);
		pool.set(k, list);
		if (list.length < 4) list.push(s);
		else s.delete();
		while (pool.size > POOL_SIZES) {
			const [old, spare] = pool.entries().next().value;
			for (const o of spare) o.delete();
			pool.delete(old);
		}
	};

	// ---- paints
	const P = { color: 0, stroke: 4, blur: 8, shader: 12, sh: 16, stops: 32, colors: 36, pos: 68, dash: 100, trim: 108, blend: 116, square: 120, size: 124 };

	// A CanvasKit paint for an sk_paint. The caller deletes everything in `own`.
	const toPaint = (p, own) => {
		const paint = new CK.Paint();
		own.push(paint);
		paint.setAntiAlias(true);
		const color = u32(p + P.color);
		paint.setColorInt(color);
		const stroke = f32(p + P.stroke);
		if (stroke > 0) {
			const sq = i32(p + P.square) !== 0;
			paint.setStyle(CK.PaintStyle.Stroke);
			paint.setStrokeWidth(stroke);
			paint.setStrokeCap(sq ? CK.StrokeCap.Butt : CK.StrokeCap.Round);
			paint.setStrokeJoin(sq ? CK.StrokeJoin.Miter : CK.StrokeJoin.Round);
		}
		const blur = f32(p + P.blur);
		if (blur > 0) {
			const mf = CK.MaskFilter.MakeBlur(CK.BlurStyle.Normal, blur, true);
			own.push(mf);
			paint.setMaskFilter(mf);
		}
		const blend = i32(p + P.blend);
		if (blend > 0) paint.setBlendMode(BLEND[blend - 1]);
		const on = f32(p + P.dash);
		if (on > 0) {
			const pe = CK.PathEffect.MakeDash([on, f32(p + P.dash + 4)], 0);
			own.push(pe);
			paint.setPathEffect(pe);
		}
		const kind = i32(p + P.shader);
		const stops = Math.min(i32(p + P.stops), 8);
		if (kind !== 0 && stops >= 2) {
			const colors = new Float32Array(stops * 4);
			const pos = [];
			let even = true;
			for (let i = 0; i < stops; i++) {
				const c = u32(p + P.colors + i * 4);
				colors[i * 4] = ((c >> 16) & 255) / 255;
				colors[i * 4 + 1] = ((c >> 8) & 255) / 255;
				colors[i * 4 + 2] = (c & 255) / 255;
				colors[i * 4 + 3] = (c >>> 24) / 255;
				pos.push(f32(p + P.pos + i * 4));
				if (pos[i] !== 0) even = false;
			}
			const ps = even ? null : pos;
			const sh = [f32(p + P.sh), f32(p + P.sh + 4), f32(p + P.sh + 8), f32(p + P.sh + 12)];
			let shader = null;
			if (kind === 1) shader = CK.Shader.MakeLinearGradient([sh[0], sh[1]], [sh[2], sh[3]], colors, ps, CK.TileMode.Clamp);
			else if (kind === 2) shader = CK.Shader.MakeRadialGradient([sh[0], sh[1]], sh[2], colors, ps, CK.TileMode.Clamp);
			else if (kind === 3) shader = CK.Shader.MakeSweepGradient(sh[0], sh[1], colors, ps, CK.TileMode.Clamp);
			if (shader) {
				own.push(shader);
				paint.setShader(shader);
				paint.setDither(true);
				paint.setColorInt(((color >>> 24) << 24) >>> 0);
			}
		}
		return paint;
	};
	// SkTrimPathEffect is not exposed by CanvasKit: shapes drawn with a trim
	// are turned into paths (with Skia's own start points) and trimmed.
	const trimOf = (p) => {
		const a = f32(p + P.trim);
		const b = f32(p + P.trim + 4);
		return a !== 0 || (b !== 0 && b < 1) ? [a, b] : null;
	};
	const free = (own) => {
		for (const o of own) o.delete();
	};
	// Draws `shape` (a Path the caller owns) or calls `direct` when the paint has no trim.
	const draw = (c, p, direct, shape) => {
		const own = [];
		const paint = toPaint(p, own);
		const trim = trimOf(p);
		if (!trim) {
			direct(cur(c), paint);
		} else {
			const path = shape();
			own.push(path);
			if (path.trim(trim[0], trim[1], false)) cur(c).drawPath(path, paint);
		}
		free(own);
	};

	// ---- color matrices (4×5 row-major, as SkColorMatrix)
	const concat = (a, b) => {
		// a after b
		const out = new Array(20);
		for (let r = 0; r < 4; r++) {
			for (let col = 0; col < 5; col++) {
				let v = col === 4 ? a[r * 5 + 4] : 0;
				for (let k = 0; k < 4; k++) v += a[r * 5 + k] * b[k * 5 + col];
				out[r * 5 + col] = v;
			}
		}
		return out;
	};
	const saturation = (s) => {
		const R = 0.213 * (1 - s);
		const G = 0.715 * (1 - s);
		const B = 0.072 * (1 - s);
		return [R + s, G, B, 0, 0, R, G + s, B, 0, 0, R, G, B + s, 0, 0, 0, 0, 0, 1, 0];
	};

	// ---- runtime effects
	const effects = new Map();
	const effect = (sksl) => {
		let e = effects.get(sksl);
		if (e) return e;
		let error = '';
		const fx = CK.RuntimeEffect.Make(sksl, (m) => (error = m));
		e = fx ? { fx, need: fx.getUniformFloatCount() } : { fx: null, error };
		if (!fx) log('sksl: ' + error, true);
		effects.set(sksl, e);
		return e;
	};
	const uniforms = (e, ptr, n) => {
		const out = new Float32Array(e.need);
		const d = dv();
		for (let i = 0; i < Math.min(e.need, n); i++) out[i] = d.getFloat32(ptr + i * 4, true);
		return out;
	};

	// ---- layers
	const L = { bounds: 0, alpha: 16, blur: 20, gray: 24, bright: 28, backdrop: 32, blur_xy: 36, blend: 44, has_matrix: 48, matrix: 52, sksl: 132, uniforms: 136, n: 140, radius: 144, glow: 148, glow2: 164 };

	// The glow passes of sk.cpp over `filter` (null = the source), then the grade.
	const finish = (l, filter, own) => {
		for (const g of l.glows) {
			if (g[0] <= 0 && g[1] <= 0) continue;
			const th = Math.min(Math.max(g[2], 0), 0.95);
			const k = (g[3] > 0 ? g[3] : 1) / (1 - th);
			const m = [k, 0, 0, 0, -th * k, 0, k, 0, 0, -th * k, 0, 0, k, 0, -th * k, 0, 0, 0, 1, 0];
			const cf = CK.ColorFilter.MakeMatrix(m);
			const bright = CK.ImageFilter.MakeColorFilter(cf, filter);
			const blurred = CK.ImageFilter.MakeBlur(g[0], g[1], CK.TileMode.Decal, bright);
			filter = CK.ImageFilter.MakeBlend(CK.BlendMode.Plus, filter, blurred);
			own.push(cf, bright, blurred, filter);
		}
		return filter;
	};
	const grade = (l) => {
		const bright = l.bright > 0 && l.bright !== 1;
		if (!(l.gray > 0 || bright || l.matrix)) return null;
		let cm = saturation(1 - l.gray);
		if (bright) cm = concat([l.bright, 0, 0, 0, 0, 0, l.bright, 0, 0, 0, 0, 0, l.bright, 0, 0, 0, 0, 0, 1, 0], cm);
		if (l.matrix) cm = concat(l.matrix, cm);
		return CK.ColorFilter.MakeMatrix(cm);
	};
	const readLayer = (p) => ({
		bounds: [f32(p), f32(p + 4), f32(p + 8), f32(p + 12)],
		alpha: f32(p + L.alpha),
		blur: [Math.hypot(f32(p + L.blur), f32(p + L.blur_xy)), Math.hypot(f32(p + L.blur), f32(p + L.blur_xy + 4))],
		gray: f32(p + L.gray),
		bright: f32(p + L.bright),
		backdrop: f32(p + L.backdrop),
		blend: i32(p + L.blend),
		matrix: i32(p + L.has_matrix) ? Array.from(floats(p + L.matrix, 20)) : null,
		sksl: cstr(u32(p + L.sksl)),
		uniforms: u32(p + L.uniforms),
		n: i32(p + L.n),
		glows: [floats(p + L.glow, 4), floats(p + L.glow2, 4)],
	});

	const saveLayer = (c, p) => {
		const t = objs[c];
		const cv = cur(c);
		const l = readLayer(p);
		const count = t.saves.length + 1;
		const fxe = l.sksl ? effect(l.sksl) : null;
		if (fxe?.fx) {
			// CanvasKit has no SkImageFilters::RuntimeShader. The layer is drawn
			// into an offscreen surface of the canvas's size under the same
			// matrix; when it is restored (endLayer), the shader runs over the
			// parent with that surface as its `src`, sampled in local
			// coordinates, which is the space sk.cpp's filter works in.
			cv.save();
			const off = acquire(t.w, t.h);
			const oc = off.getCanvas();
			oc.concat(cv.getLocalToDevice());
			t.stack.push(oc);
			t.saves.push({ off, l, fxe, u: uniforms(fxe, l.uniforms, l.n) });
			return count;
		}
		const own = [];
		const paint = new CK.Paint();
		own.push(paint);
		paint.setAlphaf(l.alpha);
		if (l.blend > 0) paint.setBlendMode(BLEND[l.blend - 1]);
		let filter = null;
		if (l.blur[0] > 0 || l.blur[1] > 0) {
			filter = CK.ImageFilter.MakeBlur(l.blur[0], l.blur[1], CK.TileMode.Decal, null);
			own.push(filter);
		}
		filter = finish(l, filter, own);
		if (filter) paint.setImageFilter(filter);
		const cf = grade(l);
		if (cf) {
			own.push(cf);
			paint.setColorFilter(cf);
		}
		const bounds = l.bounds[2] > 0 && l.bounds[3] > 0 ? rect(...l.bounds) : null;
		let backdrop = null;
		if (l.backdrop > 0) {
			backdrop = CK.ImageFilter.MakeBlur(l.backdrop, l.backdrop, CK.TileMode.Clamp, null);
			own.push(backdrop);
		}
		cv.saveLayer(paint, bounds, backdrop, 0);
		t.saves.push(null);
		free(own);
		return count;
	};

	const endLayer = (t, e) => {
		t.stack.pop();
		const parent = t.stack[t.stack.length - 1];
		const own = [];
		let img = e.off.makeImageSnapshot();
		own.push(img);
		const inv = CK.Matrix.invert(parent.getTotalMatrix());
		let blurred = null;
		if (inv && (e.l.blur[0] > 0 || e.l.blur[1] > 0)) {
			// the layer's own blur comes before its filter
			const m = parent.getTotalMatrix();
			const k = Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3]));
			blurred = acquire(t.w, t.h);
			const bp = new CK.Paint();
			const bf = CK.ImageFilter.MakeBlur(e.l.blur[0] * k, e.l.blur[1] * k, CK.TileMode.Decal, null);
			bp.setImageFilter(bf);
			blurred.getCanvas().drawImage(img, 0, 0, bp);
			img = blurred.makeImageSnapshot();
			own.push(bp, bf, img);
		}
		if (inv) {
			const child = img.makeShaderOptions(CK.TileMode.Decal, CK.TileMode.Decal, CK.FilterMode.Linear, CK.MipmapMode.None, inv);
			const shader = e.fxe.fx.makeShaderWithChildren(e.u, [child]);
			const paint = new CK.Paint();
			own.push(child, shader, paint);
			paint.setShader(shader);
			paint.setAlphaf(e.l.alpha);
			if (e.l.blend > 0) paint.setBlendMode(BLEND[e.l.blend - 1]);
			let filter = finish(e.l, null, own);
			const cf = grade(e.l);
			if (cf) {
				filter = CK.ImageFilter.MakeColorFilter(cf, filter);
				own.push(cf, filter);
			}
			if (filter) paint.setImageFilter(filter);
			parent.drawPaint(paint);
		}
		parent.restore();
		free(own);
		release(e.off);
		if (blurred) release(blurred);
	};

	const restoreOne = (t) => {
		if (!t.saves.length) return;
		const e = t.saves.pop();
		if (e) endLayer(t, e);
		else t.stack[t.stack.length - 1].restore();
	};

	// ---- text
	const provider = CK.TypefaceFontProvider.Make();
	const registered = new Set();
	const texts = new Map(); // key -> entry
	let frame = 0;
	const T = { family: 0, size: 4, weight: 8, tracking: 12, line_height: 16, align: 20, tabular: 24, italic: 28, max_lines: 32, underline: 36, size_of: 40 };

	const paragraph = (e, fg) => {
		const st = e.style;
		const ts = {
			color: CK.BLACK,
			fontFamilies: [st.family],
			fontSize: st.size,
			fontStyle: { weight: WEIGHT[Math.min(10, Math.max(1, Math.round(st.weight / 100)))], slant: st.italic ? CK.FontSlant.Italic : CK.FontSlant.Upright },
			fontVariations: [{ axis: 'wght', value: st.weight }],
			letterSpacing: st.tracking,
		};
		if (st.line_height > 0) ts.heightMultiplier = st.line_height;
		if (st.tabular) ts.fontFeatures = [{ name: 'tnum', value: 1 }];
		if (st.underline) ts.decoration = CK.UnderlineDecoration;
		const ps = { textStyle: ts, textAlign: st.align === 1 ? CK.TextAlign.Center : st.align === 2 ? CK.TextAlign.Right : CK.TextAlign.Left };
		if (st.max_lines > 0) {
			ps.maxLines = st.max_lines;
			ps.ellipsis = '…';
		}
		const b = CK.ParagraphBuilder.MakeFromFontProvider(new CK.ParagraphStyle(ps), provider);
		if (fg) {
			const bg = new CK.Paint();
			bg.setColorInt(0);
			b.pushPaintStyle(new CK.TextStyle(ts), fg, bg);
			bg.delete();
		} else {
			b.pushStyle(new CK.TextStyle(ts));
		}
		b.addText(e.text);
		b.pop();
		const para = b.build();
		b.delete();
		if (e.width > 0) {
			para.layout(e.width);
		} else {
			// Unbounded: lay out once to measure, then at that width so alignment works.
			para.layout(1e9);
			para.layout(Math.ceil(para.getMaxIntrinsicWidth()) + 1);
		}
		return para;
	};

	// ---- the imports
	const sk = {
		// surfaces
		sk_surface_raster: (w, h) => put(makeSurface(w, h)),
		sk_surface_free: (s) => {
			const surf = objs[s];
			if (!surf) return;
			if (surf.target) drop(surf.target);
			surf.delete();
			drop(s);
		},
		sk_surface_canvas: (s) => {
			const surf = objs[s];
			return (surf.target ??= target(surf));
		},
		sk_surface_pixels: () => 0,
		sk_surface_snapshot: (s) => put(objs[s].makeImageSnapshot()),
		sk_surface_write_png: () => 0,

		// canvas state
		sk_canvas_clear: (c, argb) => cur(c).clear(CK.Color4f(((argb >> 16) & 255) / 255, ((argb >> 8) & 255) / 255, (argb & 255) / 255, (argb >>> 24) / 255)),
		sk_canvas_save: (c) => {
			const t = objs[c];
			cur(c).save();
			t.saves.push(null);
			return t.saves.length;
		},
		sk_canvas_save_layer: saveLayer,
		sk_canvas_restore: (c) => restoreOne(objs[c]),
		sk_canvas_restore_to: (c, count) => {
			const t = objs[c];
			while (t.saves.length + 1 > count && t.saves.length) restoreOne(t);
		},
		sk_canvas_translate: (c, x, y) => cur(c).translate(x, y),
		sk_canvas_scale: (c, sx, sy) => cur(c).scale(sx, sy),
		sk_canvas_rotate: (c, deg) => cur(c).rotate(deg, 0, 0),
		sk_canvas_concat44: (c, m) => cur(c).concat(Array.from(floats(m, 16))),
		sk_canvas_map_rect: (c, inp, out) => {
			const m = cur(c).getTotalMatrix();
			const [x, y, w, h] = floats(inp, 4);
			let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
			for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
				const z = m[6] * px + m[7] * py + m[8] || 1;
				const dx = (m[0] * px + m[1] * py + m[2]) / z;
				const dy = (m[3] * px + m[4] * py + m[5]) / z;
				x0 = Math.min(x0, dx), y0 = Math.min(y0, dy), x1 = Math.max(x1, dx), y1 = Math.max(y1, dy);
			}
			const d = dv();
			d.setFloat32(out, x0, true), d.setFloat32(out + 4, y0, true), d.setFloat32(out + 8, x1 - x0, true), d.setFloat32(out + 12, y1 - y0, true);
		},
		sk_canvas_clip_rect: (c, x, y, w, h) => cur(c).clipRect(rect(x, y, w, h), CK.ClipOp.Intersect, true),
		sk_canvas_clip_rrect: (c, x, y, w, h, r) => cur(c).clipRRect(CK.RRectXY(rect(x, y, w, h), r, r), CK.ClipOp.Intersect, true),
		sk_canvas_clip_path: (c, p) => cur(c).clipPath(objs[p], CK.ClipOp.Intersect, true),

		// shapes
		sk_canvas_draw_paint: (c, p) => {
			const own = [];
			cur(c).drawPaint(toPaint(p, own));
			free(own);
		},
		sk_canvas_draw_rect: (c, x, y, w, h, p) =>
			draw(c, p, (cv, paint) => cv.drawRect(rect(x, y, w, h), paint), () => new CK.Path().addRect(rect(x, y, w, h))),
		sk_canvas_draw_rrect: (c, x, y, w, h, radii, p) => {
			const r = floats(radii, 4);
			const rr = Float32Array.of(x, y, x + w, y + h, r[0], r[0], r[1], r[1], r[2], r[2], r[3], r[3]);
			draw(c, p, (cv, paint) => cv.drawRRect(rr, paint), () => new CK.Path().addRRect(rr));
		},
		sk_canvas_draw_circle: (c, cx, cy, r, p) =>
			draw(c, p, (cv, paint) => cv.drawCircle(cx, cy, r, paint), () => new CK.Path().addOval(rect(cx - r, cy - r, 2 * r, 2 * r))),
		sk_canvas_draw_oval: (c, x, y, w, h, p) =>
			draw(c, p, (cv, paint) => cv.drawOval(rect(x, y, w, h), paint), () => new CK.Path().addOval(rect(x, y, w, h))),
		sk_canvas_draw_line: (c, x0, y0, x1, y1, p) =>
			draw(c, p, (cv, paint) => cv.drawLine(x0, y0, x1, y1, paint), () => new CK.Path().moveTo(x0, y0).lineTo(x1, y1)),
		sk_canvas_draw_path: (c, path, p) => draw(c, p, (cv, paint) => cv.drawPath(objs[path], paint), () => objs[path].copy()),
		sk_canvas_draw_shadow: (c, x, y, w, h, r, dx, dy, blur, spread, color) => {
			const paint = new CK.Paint();
			paint.setAntiAlias(true);
			paint.setColorInt(color);
			let mf = null;
			if (blur > 0) paint.setMaskFilter((mf = CK.MaskFilter.MakeBlur(CK.BlurStyle.Normal, blur / 2, true)));
			const rr = Math.max(r + spread, 0);
			cur(c).drawRRect(CK.RRectXY(rect(x + dx - spread, y + dy - spread, w + 2 * spread, h + 2 * spread), rr, rr), paint);
			mf?.delete();
			paint.delete();
		},

		// paths
		sk_path_new: () => put(new CK.Path()),
		sk_path_from_svg: (d) => {
			const p = CK.Path.MakeFromSVGString(cstr(d));
			return p ? put(p) : 0;
		},
		sk_path_free: (p) => {
			objs[p]?.delete();
			drop(p);
		},
		sk_path_move_to: (p, x, y) => void objs[p].moveTo(x, y),
		sk_path_line_to: (p, x, y) => void objs[p].lineTo(x, y),
		sk_path_quad_to: (p, x1, y1, x2, y2) => void objs[p].quadTo(x1, y1, x2, y2),
		sk_path_cubic_to: (p, x1, y1, x2, y2, x3, y3) => void objs[p].cubicTo(x1, y1, x2, y2, x3, y3),
		sk_path_close: (p) => void objs[p].close(),
		sk_path_add_rrect: (p, x, y, w, h, r) => void objs[p].addRRect(CK.RRectXY(rect(x, y, w, h), r, r)),
		sk_path_add_circle: (p, cx, cy, r) => void objs[p].addOval(rect(cx - r, cy - r, 2 * r, 2 * r)),
		sk_path_bounds: (p, out) => {
			const b = objs[p].getBounds();
			const d = dv();
			d.setFloat32(out, b[0], true), d.setFloat32(out + 4, b[1], true), d.setFloat32(out + 8, b[2] - b[0], true), d.setFloat32(out + 12, b[3] - b[1], true);
		},
		sk_path_length: (p) => {
			const it = new CK.ContourMeasureIter(objs[p], false, 1);
			let len = 0;
			for (let m = it.next(); m; m = it.next()) {
				len += m.length();
				m.delete();
			}
			it.delete();
			return len;
		},

		// images
		sk_image_from_file: (path) => {
			const data = files.get(cstr(path));
			const img = data ? CK.MakeImageFromEncoded(data) : null;
			return img ? put(img) : 0;
		},
		sk_image_free: (i) => {
			objs[i]?.delete();
			drop(i);
		},
		sk_image_size: (i, w, h) => {
			const d = dv();
			d.setInt32(w, objs[i].width(), true), d.setInt32(h, objs[i].height(), true);
		},
		sk_image_from_pixels: (px, w, h, rowBytes) => {
			const info = { width: w, height: h, colorType: CK.ColorType.BGRA_8888, alphaType: CK.AlphaType.Premul, colorSpace: CK.ColorSpace.SRGB };
			const img = CK.MakeImage(info, bytes(px, h * rowBytes).slice(), rowBytes);
			return img ? put(img) : 0;
		},
		sk_canvas_draw_image_tiled: (c, i, x, y, w, h, dx, dy, alpha, blend) => {
			const paint = new CK.Paint();
			const shader = objs[i].makeShaderOptions(CK.TileMode.Repeat, CK.TileMode.Repeat, CK.FilterMode.Nearest, CK.MipmapMode.None, CK.Matrix.translated(dx, dy));
			paint.setShader(shader);
			paint.setAlphaf(alpha);
			if (blend > 0) paint.setBlendMode(BLEND[blend - 1]);
			cur(c).drawRect(rect(x, y, w, h), paint);
			shader.delete();
			paint.delete();
		},
		sk_canvas_draw_image: (c, i, src, x, y, w, h, alpha) => {
			const img = objs[i];
			if (!img) return;
			const paint = new CK.Paint();
			paint.setAntiAlias(true);
			paint.setAlphaf(alpha);
			const s = src ? floats(src, 4) : [0, 0, img.width(), img.height()];
			cur(c).drawImageRectOptions(img, rect(s[0], s[1], s[2], s[3]), rect(x, y, w, h), CK.FilterMode.Linear, CK.MipmapMode.None, paint);
			paint.delete();
		},

		// text
		sk_font_register: (family, path) => {
			const fam = cstr(family);
			const file = cstr(path);
			if (registered.has(fam + '\0' + file)) return 1;
			const data = files.get(file);
			if (!data) return 0;
			provider.registerFont(data, fam);
			registered.add(fam + '\0' + file);
			return 1;
		},
		sk_text_layout: (utf8, len, st, maxWidth) => {
			const family = cstr(u32(st)) ?? '';
			const key = family + '\0' + latin(st + 4, T.size_of - 4) + maxWidth + '\0' + latin(utf8, len);
			let e = texts.get(key);
			if (!e) {
				e = {
					key,
					text: str(utf8, len),
					width: maxWidth,
					style: {
						family,
						size: f32(st + T.size),
						weight: f32(st + T.weight) > 0 ? Math.trunc(f32(st + T.weight)) : 400,
						tracking: f32(st + T.tracking),
						line_height: f32(st + T.line_height),
						align: i32(st + T.align),
						tabular: i32(st + T.tabular),
						italic: i32(st + T.italic),
						max_lines: i32(st + T.max_lines),
						underline: i32(st + T.underline),
					},
					painted: new Map(), // paint bytes -> { para, used }
				};
				e.para = paragraph(e, null);
				e.id = put(e);
				texts.set(key, e);
			}
			e.used = frame;
			return e.id;
		},
		sk_text_get_metrics: (t, out) => {
			const p = objs[t].para;
			const d = dv();
			d.setFloat32(out, p.getLongestLine(), true);
			d.setFloat32(out + 4, p.getHeight(), true);
			d.setFloat32(out + 8, p.getAlphabeticBaseline(), true);
			d.setFloat32(out + 12, p.getMaxIntrinsicWidth(), true);
			d.setInt32(out + 16, p.getLineMetrics().length, true);
		},
		// A paragraph keeps the paint it was built with, so each paint a text is
		// drawn with gets its own paragraph (sk.cpp repaints one layout through
		// a ParagraphPainter instead). They are dropped a few frames after
		// their last use.
		sk_text_draw: (c, t, x, y, p) => {
			const e = objs[t];
			const key = latin(p, P.size);
			let v = e.painted.get(key);
			if (!v) {
				const own = [];
				v = { para: paragraph(e, toPaint(p, own)) };
				free(own);
				e.painted.set(key, v);
			}
			v.used = frame;
			e.used = frame;
			cur(c).drawParagraph(v.para, x, y);
		},
		sk_frame_end: () => {
			frame++;
			for (const e of texts.values()) {
				for (const [k, v] of e.painted) {
					if (frame - v.used > 3) {
						v.para.delete();
						e.painted.delete(k);
					}
				}
				if (texts.size >= 256 && frame - e.used > 30) {
					for (const v of e.painted.values()) v.para.delete();
					e.para.delete();
					drop(e.id);
					texts.delete(e.key);
				}
			}
		},

		// runtime effects
		sk_canvas_draw_sksl: (c, sksl, u, n, x, y, w, h, err, errLen) => {
			const e = effect(cstr(sksl));
			if (!e.fx) {
				if (err && errLen) {
					const msg = new TextEncoder().encode(e.error).subarray(0, errLen - 1);
					bytes(err, errLen).set(msg);
					bytes(err, errLen)[msg.length] = 0;
				}
				return 0;
			}
			const shader = e.fx.makeShader(uniforms(e, u, n));
			const paint = new CK.Paint();
			paint.setShader(shader);
			paint.setDither(true);
			cur(c).drawRect(rect(x, y, w, h), paint);
			shader.delete();
			paint.delete();
			return 1;
		},

		// GPU: the page owns the surface
		sk_gpu_new_gl: () => 0,
		sk_gpu_free: () => {},
		sk_gpu_window_surface: () => 0,
		sk_gpu_offscreen: () => 0,
		sk_gpu_flush: () => {},
	};

	// What Odin's runtime imports on js_wasm32 (core/sys/wasm/js/odin.js).
	let line = ['', ''];
	const env = {
		write: (fd, ptr, len) => {
			const i = fd === 2 ? 1 : 0;
			line[i] += str(ptr, len);
			const parts = line[i].split('\n');
			line[i] = parts.pop();
			for (const s of parts) log(s, i === 1);
		},
		trap: () => {
			throw new Error('trap');
		},
		alert: (ptr, len) => log(str(ptr, len), true),
		abort: () => {
			throw new Error('abort');
		},
		evaluate: () => {},
		time_now: () => BigInt(Date.now()) * 1000000n,
		tick_now: () => performance.now(),
		time_sleep: () => {},
		sqrt: Math.sqrt,
		sin: Math.sin,
		cos: Math.cos,
		pow: Math.pow,
		fmuladd: (x, y, z) => x * y + z,
		ln: Math.log,
		exp: Math.exp,
		ldexp: (x, e) => x * Math.pow(2, e),
		rand_bytes: (ptr, len) => crypto.getRandomValues(bytes(ptr, len)),
	};

	return {
		imports: { 'system:skshim': sk, odin_env: env },
		attach: (memory) => (mem = memory),
		// The surface offscreen layers are made compatible with, and a canvas handle for it.
		target: (surface) => {
			rootSurface ??= surface;
			return target(surface);
		},
		// For a frame drawn into only the top-left w×h of its surface (the
		// caller clips to that): filter layers then work at that size too.
		resize: (handle, w, h) => {
			objs[handle].w = Math.max(1, Math.round(w));
			objs[handle].h = Math.max(1, Math.round(h));
		},
		cstr,
		files,
		// Frees everything this instance made (paths, images, paragraphs, spare
		// surfaces). For pages that replace a module while they run; surfaces
		// handed to target() stay the caller's.
		dispose: () => {
			for (const e of texts.values()) {
				for (const v of e.painted.values()) v.para.delete();
				e.para.delete();
				objs[e.id] = null;
			}
			texts.clear();
			for (const t of objs) {
				if (!t?.saves) continue;
				for (const s of t.saves) if (s) s.off.delete();
				t.saves.length = 0;
			}
			for (const o of objs) if (o && !o.saves && typeof o.delete === 'function') o.delete();
			objs.length = 1;
			for (const list of pool.values()) for (const s of list) s.delete();
			pool.clear();
			for (const e of effects.values()) e.fx?.delete();
			effects.clear();
			provider.delete();
		},
	};
}
