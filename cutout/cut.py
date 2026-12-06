#!/usr/bin/env python3
"""Cuts one person out of a clip, cleanly enough to put them on another shot.

  SAM 2.1 picks the person on the first frame (from a point or a box you give),
  MatAnyone 2 carries that matte through the clip (soft, hair-level, stable
  from frame to frame), pymatting takes the old background's color out of the
  edges. The result is a ProRes 4444 with alpha, its colors premultiplied (the
  renderer's footage decoder hands Skia bgra as premultiplied), plus a preview.

  ./run cut.py VIDEO --point 0.4,0.5 [-o out.mov]
      --from S --len S          the part of VIDEO to cut (seconds)
      --point X,Y               on the person, 0..1 of the frame (repeatable)
      --neg X,Y                 not the person (repeatable)
      --box X0,Y0,X1,Y1         around the person, 0..1 (instead of / with points)
      --mask PNG                a first-frame mask of your own (skips SAM)
      --size N                  matte at this short side (default 1080: full HD)
      --no-decontam             skip the edge color cleanup (faster)

Writes OUT (.mov), OUT.preview.mp4 (over magenta, to judge the edges) and
OUT.pick.jpg (the first frame with what SAM picked, to check the target).
"""
import argparse, json, subprocess, sys, time
from pathlib import Path
import numpy as np
import torch
import torch.nn.functional as F
import cv2

DEV = torch.device("cuda" if torch.cuda.is_available() else "cpu")  # ROCm shows up as cuda


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height,r_frame_rate", "-of", "json", str(path)],
                         capture_output=True, check=True, text=True).stdout
    s = json.loads(out)["streams"][0]
    return s["width"], s["height"], s["r_frame_rate"]


def read_frames(path, start, length, w, h, crop=None):
    cmd = ["ffmpeg", "-v", "error", "-nostdin"]
    if start: cmd += ["-ss", f"{start}"]
    cmd += ["-i", str(path)]
    if length: cmd += ["-t", f"{length}"]
    vf = f"scale={w}:{h}:flags=lanczos"
    if crop:
        x0, y0, x1, y1 = crop
        vf = f"crop=iw*{x1 - x0}:ih*{y1 - y0}:iw*{x0}:ih*{y0}," + vf
    cmd += ["-an", "-vf", vf, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    n = w * h * 3
    while True:
        b = p.stdout.read(n)
        if len(b) < n: break
        yield np.frombuffer(b, np.uint8).reshape(h, w, 3)
    p.wait()


def pair(s, n):
    v = [float(x) for x in s.split(",")]
    if len(v) != n: sys.exit(f"cut.py: expected {n} numbers, got {s!r}")
    return v


def pick(frame, points, negs, box):
    """The person's mask on the first frame, by SAM 2.1."""
    from transformers import Sam2Model, Sam2Processor
    from PIL import Image
    name = "facebook/sam2.1-hiera-large"
    proc = Sam2Processor.from_pretrained(name)
    model = Sam2Model.from_pretrained(name).to(DEV).eval()
    h, w = frame.shape[:2]
    kw = {}
    if points or negs:
        pts = [[x * w, y * h] for x, y in points + negs]
        kw["input_points"] = [[pts]]
        kw["input_labels"] = [[[1] * len(points) + [0] * len(negs)]]
    if box:
        kw["input_boxes"] = [[[box[0] * w, box[1] * h, box[2] * w, box[3] * h]]]
    inputs = proc(images=Image.fromarray(frame), return_tensors="pt", **kw).to(DEV)
    with torch.inference_mode():
        out = model(**inputs)
    masks = proc.post_process_masks(out.pred_masks.cpu(), inputs["original_sizes"])[0][0]  # (3, H, W)
    best = int(out.iou_scores[0, 0].argmax())
    m = masks[best].numpy().astype(np.uint8) * 255
    del model
    torch.cuda.empty_cache() if DEV.type == "cuda" else None
    return m


def closed(mask, r=10):
    """What MatAnyone's own process_video does to the first mask."""
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (r, r))
    d = cv2.dilate((mask > 0).astype(np.float32), k) * 255
    return cv2.erode((d == 255).astype(np.float32), k) * 255


def islands_out(al, keep=0.02):
    """Alpha without the specks that don't touch the person: only the parts at
    least `keep` of the largest one's size stay (a hand blurred off the arm
    is big enough to keep; a fleck of the background isn't)."""
    n, lab, stats, _ = cv2.connectedComponentsWithStats((al > 0.05).astype(np.uint8), connectivity=8)
    if n <= 2: return al
    area = stats[1:, cv2.CC_STAT_AREA]
    ok = np.zeros(n, bool)
    ok[1:] = area >= keep * area.max()
    # the soft rim around what stays (below 0.05) stays with it
    m = cv2.dilate(ok[lab].astype(np.uint8), np.ones((9, 9), np.uint8))
    return al * m


def matte(frames, m0, size=1080, warmup=10):
    """MatAnyone 2's alpha (H, W floats in 0..1) for every frame, from a
    first-frame mask; matted at `size` on the short side, returned at the
    frames' own size."""
    from matanyone2 import MatAnyone2, InferenceCore
    H, W = frames[0].shape[:2]
    model = MatAnyone2.from_pretrained("PeiqingYang/MatAnyone2").to(DEV).eval()
    core = InferenceCore(model, cfg=model.cfg, device=DEV)
    mh, mw = H, W
    if min(H, W) > size:
        s = size / min(H, W)
        mh, mw = int(H * s), int(W * s)
    mask = torch.from_numpy(closed(m0)).float().to(DEV)
    if (mh, mw) != (H, W):
        mask = F.interpolate(mask[None, None], size=(mh, mw), mode="nearest")[0, 0]

    def img(f):
        t = torch.from_numpy(f).to(DEV).permute(2, 0, 1).float() / 255
        return F.interpolate(t[None], size=(mh, mw), mode="area")[0] if (mh, mw) != (H, W) else t

    alphas = []
    with torch.inference_mode(), torch.amp.autocast(device_type=DEV.type, enabled=DEV.type == "cuda"):
        # warm up on the first frame, as MatAnyone does
        first = img(frames[0])
        core.step(first, mask, objects=[1])
        core.step(first, first_frame_pred=True)
        for _ in range(warmup - 1):
            core.step(first, first_frame_pred=True)
        for i, f in enumerate(frames):
            p = core.step(img(f), first_frame_pred=(i == 0))
            al = core.output_prob_to_mask(p).float().clamp(0, 1)
            if (mh, mw) != (H, W):
                al = F.interpolate(al[None, None], size=(H, W), mode="bilinear", align_corners=False)[0, 0]
            alphas.append(islands_out(al.cpu().numpy()))
            if i % 25 == 0: print(f"  matte {i}/{len(frames)}", flush=True)
    del core, model
    if DEV.type == "cuda": torch.cuda.empty_cache()
    return alphas


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("-o", "--out")
    ap.add_argument("--from", dest="start", type=float, default=0)
    ap.add_argument("--len", dest="length", type=float, default=0)
    ap.add_argument("--point", action="append", default=[])
    ap.add_argument("--neg", action="append", default=[])
    ap.add_argument("--box")
    ap.add_argument("--mask")
    ap.add_argument("--crop", help="X0,Y0,X1,Y1: only this part of the frame, 0..1")
    ap.add_argument("--size", type=int, default=1080)
    ap.add_argument("--max-w", type=int, default=1920)
    ap.add_argument("--warmup", type=int, default=10)
    ap.add_argument("--no-decontam", action="store_true")
    a = ap.parse_args()

    src = Path(a.video)
    out = Path(a.out or src.with_suffix(".cut.mov"))
    sw, sh, rate = probe(src)
    crop = pair(a.crop, 4) if a.crop else None
    if crop: sw, sh = sw * (crop[2] - crop[0]), sh * (crop[3] - crop[1])
    k = min(1, a.max_w / sw)
    W, H = int(sw * k) // 2 * 2, int(sh * k) // 2 * 2
    print(f"device {DEV} ({torch.cuda.get_device_name(0) if DEV.type == 'cuda' else 'cpu'}), {W}x{H} @ {rate}", flush=True)

    t0 = time.time()
    frames = list(read_frames(src, a.start, a.length, W, H, crop))
    if not frames: sys.exit("cut.py: no frames")
    print(f"{len(frames)} frames read ({time.time() - t0:.1f}s)", flush=True)

    # 1. who: the first frame's mask
    t0 = time.time()
    if a.mask:
        m0 = cv2.resize(cv2.imread(a.mask, cv2.IMREAD_GRAYSCALE), (W, H), interpolation=cv2.INTER_NEAREST)
    else:
        points = [pair(p, 2) for p in a.point] or ([] if a.box else [[0.5, 0.5]])
        m0 = pick(frames[0], points, [pair(p, 2) for p in a.neg], pair(a.box, 4) if a.box else None)
    t_pick = time.time() - t0
    view = frames[0].copy()
    view[m0 > 0] = (view[m0 > 0] * 0.4 + np.array([255, 0, 255]) * 0.6).astype(np.uint8)
    cv2.imwrite(str(out.with_suffix(".pick.jpg")), cv2.cvtColor(view, cv2.COLOR_RGB2BGR))
    print(f"picked ({t_pick:.1f}s) → {out.with_suffix('.pick.jpg')}", flush=True)

    # 2. the matte, through the clip
    t0 = time.time()
    alphas = matte(frames, m0, a.size, a.warmup)
    t_matte = time.time() - t0
    print(f"matted {len(frames)} frames: {t_matte:.1f}s ({len(frames) / t_matte:.1f} fps)", flush=True)

    # 3. clean edges, write
    if not a.no_decontam:
        from pymatting import estimate_foreground_ml
    enc = lambda path, args: subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{W}x{H}", "-r", rate,
         "-i", "-", *args, str(path)], stdin=subprocess.PIPE)
    mov = enc(out, ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16"])
    prev = enc(out.with_suffix(".preview.mp4"), ["-vf", "format=yuv420p", "-c:v", "libx264", "-crf", "16"])
    magenta = np.array([1.0, 0.0, 1.0], np.float32)
    t0 = time.time()
    for i, (f, al) in enumerate(zip(frames, alphas)):
        fr = f.astype(np.float32) / 255
        if a.no_decontam:
            fg = fr
        else:
            # only around the person: outside it alpha is 0 and the color doesn't matter
            fg = fr.copy()
            ys, xs = np.nonzero(al > 0.004)
            if len(xs):
                m = 24
                y0, y1 = max(ys.min() - m, 0), min(ys.max() + m + 1, H)
                x0, x1 = max(xs.min() - m, 0), min(xs.max() + m + 1, W)
                fg[y0:y1, x0:x1] = np.clip(estimate_foreground_ml(
                    fr[y0:y1, x0:x1].astype(np.float64), al[y0:y1, x0:x1].astype(np.float64), n_big_iterations=2), 0, 1)
        a3 = al[..., None]
        pm = fg * a3  # premultiplied
        mov.stdin.write((np.dstack([pm, al]) * 255 + 0.5).astype(np.uint8).tobytes())
        comp = pm + magenta * (1 - a3)
        prev.stdin.write((np.dstack([comp, np.ones_like(al)]) * 255 + 0.5).astype(np.uint8).tobytes())
    for p in (mov, prev):
        p.stdin.close()
        p.wait()
    t_write = time.time() - t0
    n = len(frames)
    cov = np.max(np.stack(alphas), axis=0)
    ys, xs = np.nonzero(cov > 0.5)
    box = [0, 0, 1, 1] if len(xs) == 0 else [xs.min() / W, ys.min() / H, (xs.max() + 1) / W, (ys.max() + 1) / H]
    num, _, den = rate.partition("/")
    meta = {"src": str(src), "from": a.start, "crop": crop or [0, 0, 1, 1], "w": W, "h": H,
            "fps": float(num) / float(den or 1), "frames": n, "len": round(n * float(den or 1) / float(num), 4),
            "box": [round(v, 4) for v in box]}
    out.with_suffix(".json").write_text(json.dumps(meta, indent=1))
    print(f"written ({t_write:.1f}s{'' if a.no_decontam else ', with edge cleanup'}) → {out}")
    print(f"total: pick {t_pick:.1f}s, matte {t_matte:.1f}s, edges+write {t_write:.1f}s for {n} frames "
          f"= {(t_pick + t_matte + t_write) / n:.2f}s/frame")


if __name__ == "__main__":
    main()
