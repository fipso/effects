#!/usr/bin/env python3
"""Recasts a shot: one person in it becomes someone else, from a picture (or a
clip) of them, with the original's performance, camera and background.

  1. matte    SAM 2.1 + MatAnyone 2 (cut.py's) find the person through the shot
  2. prep     what Wan 2.2 Animate reads: their pose (Wan's own ViTPose and
              skeleton drawing), their face crops, the shot with them masked
              out, the mask; and the new person's picture (from --ref, or the
              best frame of a --ref clip)
  3. gen      Wan 2.2 Animate 14B, replace mode (diffusers, the transformer
              from a GGUF, the relighting LoRA), in 77-frame segments; or
              with --backend, a model on fal.ai (cloud.py: Kling O1 video
              edit, MiniMax H3 Max Recast, Wan Animate), which gets the shot
              and the pictures and gives the whole frame back
  4. comp     only the person is kept from Wan's frames: the new person is
              matted, and they (and where the old one was) go over the
              original footage, color-matched to it; everything else stays
              the source pixels

  ./run recast.py SHOT.mp4 --ref NEW.jpg --box 0.3,0.1,0.6,1 [-o out.mp4]
      --ref PATH            the new person: an image (repeatable: Kling takes up
                            to 4 views), or a clip (its best frames)
      --backend B           local (default) | kling | kling-std | h3 | wan: the
                            last four on fal.ai (FAL_KEY), priced in cloud.py;
                            the cost is shown and asked for before anything is
                            sent (--yes: without asking)
      --res R               for h3: 768P | 1080P; for wan: 480p | 580p | 720p
      --margin F            cloud: how far around the person (0..1 of the
                            height) its frames may be used (default 0.08)
      --from S --len S      the part of SHOT to use (seconds)
      --point X,Y / --neg X,Y / --box X0,Y0,X1,Y1 / --mask PNG
                            who to replace, on the first frame (as in cut.py)
      --area WxH            generation size by pixel area (default 832x480;
                            1280x720 is Wan's full size, ~3x slower)
      --steps N             denoising steps (default 20)
      --mask-shape box|body what Wan may repaint: the person's box, as Wan
                            does (room for a different build), or their
                            dilated silhouette (keeps more of the shot)
      --quant Q             GGUF of the transformer (default Q6_K; Q8_0 is
                            closer to bf16 and tight in 24 GB)
      --no-relight          without the relighting LoRA
      --prompt TEXT --seed N --overlap N (frames carried between segments, 1 or 5)
      --redo STAGE          run again from matte|prep|gen|comp (else stages
                            whose results are in OUT.work/ are skipped; a new
                            --ref needs --redo prep; a cloud result is kept
                            and only paid for again with --redo gen)
      --mov                 also the new person alone, ProRes 4444 with alpha
      --vram GB             the most PyTorch may take on the GPU (default 20 of
                            24: the desktop runs on it too)
      --ram GB              the most RAM it may take (default 20 of 32): it runs
                            in a systemd scope of that size, so running out
                            kills it and not the session around it
      --offload             the transformer's blocks kept in RAM and brought
                            to the GPU one at a time (a few GB of VRAM instead
                            of ~17, for long shots or --area 1280x720; give
                            it --ram 28 and close what you can)

Writes OUT (the shot, recast, with the source's audio), OUT.raw.mp4 (Wan's
frames as they came), OUT.compare.mp4 (source | result) and OUT.work/ (every
stage's results; prep.mp4 shows what Wan was given).
"""
import argparse, json, os, shutil, subprocess, sys, time
# (not expandable_segments, which would save ~1.5 GB of the allocator's
# cache: with it, on ROCm, MatAnyone's mattes come out NaN)
from pathlib import Path
import numpy as np
import cv2
import torch

sys.path.insert(0, str(Path(__file__).parent / "wan_pose"))
from cut import DEV, probe, read_frames, pair, pick, matte
import cloud

WAN = "Wan-AI/Wan2.2-Animate-14B"
WAN_DIFFUSERS = "Wan-AI/Wan2.2-Animate-14B-Diffusers"
GGUF = "QuantStack/Wan2.2-Animate-14B-GGUF"
PROMPT = "视频中的人在做动作"  # Wan's own default: "the person in the video is moving"
STAGES = ["matte", "prep", "gen", "comp"]


def log(*a):
    print(*a, flush=True)


def hf_dir(repo, pattern):
    from huggingface_hub import snapshot_download
    return Path(snapshot_download(repo, allow_patterns=[pattern]))


def gen_size(w, h, area):
    """The largest size with w/h's aspect within `area` pixels, both sides
    multiples of 16 (VAE 8 x patch 2)."""
    k = (area / (w * h)) ** 0.5
    return max(16, int(w * k) // 16 * 16), max(16, int(h * k) // 16 * 16)


def bbox(m, th=0.5):
    ys, xs = np.nonzero(m > th)
    if len(xs) == 0: return None
    return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1


def encoder(path, w, h, fps, args, pix="rgb24"):
    return subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", pix, "-s", f"{w}x{h}",
                             "-r", fps, "-i", "-", *args, str(path)], stdin=subprocess.PIPE)


def write_mp4(path, frames, fps, crf=14, audio=None):
    h, w = frames[0].shape[:2]
    args = ["-c:v", "libx264", "-crf", str(crf), "-preset", "slow", "-pix_fmt", "yuv420p"]
    tmp = path.with_suffix(".noaudio.mp4") if audio else path
    p = encoder(tmp, w, h, fps, args)
    for f in frames: p.stdin.write(np.ascontiguousarray(f).tobytes())
    p.stdin.close(); p.wait()
    if audio:
        src, start, length = audio
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", str(tmp)]
        if start: cmd += ["-ss", str(start)]
        cmd += ["-i", str(src)]
        if length: cmd += ["-t", str(length)]
        cmd += ["-map", "0:v", "-map", "1:a?", "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", str(path)]
        subprocess.run(cmd, check=True)
        tmp.unlink()


# ---- 2. prep: pose, face, background, mask (as Wan's preprocess_data.py --replace_flag)

def pose_models():
    from pose2d import Pose2d
    d = hf_dir(WAN, "process_checkpoint/*") / "process_checkpoint"
    return Pose2d(checkpoint=str(d / "pose2d/vitpose_h_wholebody.onnx"),
                  detector_checkpoint=str(d / "det/yolov10m.onnx"), device="cpu")


def track_pose(pose, frames, alphas):
    """Wan's pose metas, one per frame, for the matted person only: ViTPose
    is given their box (from the matte) instead of the detector's biggest
    person, and sees nothing outside them, so others in the shot don't
    steal it. None where they're out of the frame."""
    from pose2d_utils import load_pose_metas_from_kp2ds_seq
    h, w = frames[0].shape[:2]
    pad = int(0.04 * h)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * pad + 1, 2 * pad + 1))
    metas = []
    for i, (f, al) in enumerate(zip(frames, alphas)):
        b = bbox(al)
        if b is None:
            metas.append(None)
            continue
        x0, y0, x1, y1 = b
        box = np.array([max(x0 - pad, 0), max(y0 - pad, 0), min(x1 + pad, w), min(y1 + pad, h), 1.0])
        keep = cv2.dilate((al > 0.1).astype(np.uint8), kernel)
        # Pose2d.__call__ swaps the channels of what it's given; so does this
        img = cv2.cvtColor(f, cv2.COLOR_BGR2RGB)
        img = np.where(keep[..., None] > 0, img, 0).astype(np.uint8)
        x, center, scale = pose.model.preprocess(img, box)
        kp = pose.model(x[None], center[None], scale[None])
        metas.append(load_pose_metas_from_kp2ds_seq(kp, width=w, height=h)[0])
        if i % 25 == 0: log(f"  pose {i}/{len(frames)}")
    return metas


def prep(frames, alphas, mask_shape, full):
    """`full`: the same frames at the shot's size, which the faces are cut
    from (Wan cuts them from the small ones: a face 15 px high there is mush
    at 512x512)."""
    from pose2d_utils import AAPoseMeta
    from human_visualization import draw_aapose_by_meta_new
    from utils import get_face_bboxes, get_mask_body_img, get_aug_mask
    h, w = frames[0].shape[:2]
    fh, fw = full[0].shape[:2]
    metas = track_pose(pose_models(), frames, alphas)
    poses, faces, bgs, masks = [], [], [], []
    face_box = None
    for f, ff, al, meta in zip(frames, full, alphas, metas):
        if meta is None:
            poses.append(np.zeros_like(f))
            m = np.zeros((h, w), np.uint8)
        else:
            poses.append(draw_aapose_by_meta_new(np.zeros_like(f), AAPoseMeta.from_humanapi_meta(meta)))
            fk = meta["keypoints_face"]
            # a face turned away keeps the last good crop rather than a box around noise
            if fk[1:, 2].mean() > 0.3 or face_box is None:
                face_box = get_face_bboxes(fk[:, :2], scale=1.3, image_shape=(fh, fw))
            # Wan's replacement mask: the person, dilated (7px, 3 times), then for "box"
            # filled to their box (get_aug_mask with one cell)
            m = (al > 0.5).astype(np.uint8)
            _, m = get_mask_body_img(f, m, iterations=3, k=7)
            if mask_shape == "box" and m.any():
                m = get_aug_mask(m, w_len=1, h_len=1)
        if face_box is None:
            faces.append(np.zeros((512, 512, 3), np.uint8))
        else:
            x1, x2, y1, y2 = face_box
            faces.append(cv2.resize(ff[y1:y2, x1:x2], (512, 512), interpolation=cv2.INTER_CUBIC))
        bgs.append((f * (1 - m[..., None])).astype(np.uint8))
        masks.append(m * 255)
    return np.stack(poses), np.stack(faces), np.stack(bgs), np.stack(masks)


def best_refs(path, pose, k=1):
    """The k frames of a clip of the new person that show them best (a
    sharp, big, confidently found face, and as much of their body as
    possible), at least a second apart."""
    from pose2d_utils import load_pose_metas_from_kp2ds_seq
    w, h, _ = probe(path)
    k = min(1, 1280 / max(w, h))
    w, h = int(w * k) // 2 * 2, int(h * k) // 2 * 2
    frames = list(read_frames(path, 0, 0, w, h))
    picks = np.linspace(0, len(frames) - 1, min(48, len(frames))).astype(int)
    _, _, rate = probe(path)
    num, _, den = rate.partition("/")
    gap = float(num) / float(den or 1)
    scored = []
    for i in picks:
        f = frames[i]
        meta = pose([f])[0]
        face, body = meta["keypoints_face"], meta["keypoints_body"]
        conf = face[1:, 2].mean()
        if conf < 0.5: continue
        fx, fy = face[1:, 0] * w, face[1:, 1] * h
        x0, x1, y0, y1 = int(fx.min()), int(fx.max()) + 1, int(fy.min()), int(fy.max()) + 1
        crop = cv2.cvtColor(f[max(y0, 0):y1, max(x0, 0):x1], cv2.COLOR_RGB2GRAY)
        if crop.size < 400: continue
        sharp = cv2.Laplacian(crop, cv2.CV_64F).var() ** 0.5
        s = conf * np.sqrt((x1 - x0) * (y1 - y0)) * sharp * (0.5 + body[:, 2].mean())
        scored.append((s, i))
    if not scored: sys.exit(f"recast.py: no clear face in {path}")
    chosen = []
    for s, i in sorted(scored, reverse=True):
        if all(abs(i - j) >= gap for j in chosen): chosen.append(i)
        if len(chosen) == k: break
    log(f"  refs: frames {chosen} of {len(frames)}")
    return [frames[i] for i in chosen]


def grid(pose, face, bg, mask):
    h, w = pose.shape[:2]
    face = cv2.resize(face, (w, h)) if face.shape[:2] != (h, w) else face
    top = np.concatenate([pose, face], 1)
    bot = np.concatenate([bg, np.repeat(mask[..., None], 3, 2)], 1)
    g = np.concatenate([top, bot], 0)
    return cv2.resize(g, (w // 16 * 16, h // 16 * 16))


# ---- 3. gen: Wan 2.2 Animate, replace mode

def generate(ref, poses, faces, bgs, masks, a):
    from PIL import Image
    from diffusers import WanAnimatePipeline, WanAnimateTransformer3DModel, GGUFQuantizationConfig
    from huggingface_hub import hf_hub_download
    t0 = time.time()
    # the text encoder (UMT5-XXL, 11 GB) only once, and gone before the transformer comes
    pipe = WanAnimatePipeline.from_pretrained(WAN_DIFFUSERS, transformer=None, torch_dtype=torch.bfloat16)
    pipe.text_encoder.to(DEV)
    with torch.inference_mode():
        embeds, _ = pipe.encode_prompt(a.prompt, do_classifier_free_guidance=False, max_sequence_length=512, device=DEV)
    pipe.text_encoder = None
    import gc; gc.collect()
    torch.cuda.empty_cache()
    log(f"  prompt encoded ({time.time() - t0:.0f}s)")

    t0 = time.time()
    gguf = hf_hub_download(GGUF, f"Wan2.2-Animate-14B-{a.quant}.gguf")
    pipe.transformer = WanAnimateTransformer3DModel.from_single_file(
        gguf, quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
        config=WAN_DIFFUSERS, subfolder="transformer", torch_dtype=torch.bfloat16,
        # straight onto the GPU from the (memory-mapped) file: in RAM first, it
        # takes 15 GB of it
        device=None if a.offload else DEV)
    if not a.no_relight:
        # saved by peft around Wan's own model ("base_model.model.blocks.N.self_attn.q…");
        # as "diffusion_model.…" diffusers' converter for Wan LoRAs takes it
        from safetensors.torch import load_file
        sd = load_file(hf_dir(WAN, "relighting_lora/*") / "relighting_lora/adapter_model.safetensors")
        sd = {k.replace("base_model.model.", "diffusion_model.", 1): v for k, v in sd.items()}
        pipe.load_lora_weights(sd, adapter_name="relight")
        del sd
        n = sum(1 for _ in pipe.transformer.named_modules() if _[0].endswith("lora_A.relight"))
        if n == 0: sys.exit("recast.py: the relighting LoRA went nowhere")
        log(f"  relighting LoRA on {n} layers")
    # what's on the GPU besides the transformer: the VAE in bf16 (half the
    # activations of fp32), tiled; CLIP stays on the CPU (it reads one image,
    # and encode_image runs it where it is)
    pipe.image_encoder.to(torch.float32)
    pipe.vae.enable_tiling(tile_sample_min_height=192, tile_sample_min_width=192,
                           tile_sample_stride_height=160, tile_sample_stride_width=160)
    pipe.vae.to(DEV)
    if a.offload:
        # the transformer's blocks wait in RAM and come to the GPU one at a time:
        # a few GB of VRAM instead of ~17, but ~17 GB more of RAM (no streams:
        # they'd pin a second copy)
        pipe.transformer.enable_group_offload(DEV, offload_device=torch.device("cpu"), offload_type="block_level",
                                              num_blocks_per_group=1, low_cpu_mem_usage=True)
    import gc; gc.collect()
    log(f"  model loaded ({time.time() - t0:.0f}s, {torch.cuda.memory_allocated() / 2**30:.1f} GiB on the GPU)")

    h, w = poses.shape[1:3]
    pil = lambda arr: [Image.fromarray(x) for x in arr]
    steps_done = [0]

    def tick(p, i, t, kw):
        steps_done[0] += 1
        if steps_done[0] % 5 == 0: log(f"  step {steps_done[0]} ({time.time() - t0:.0f}s)")
        return kw

    t0 = time.time()
    with torch.inference_mode():
        out = pipe(
            image=Image.fromarray(ref), pose_video=pil(poses), face_video=pil(faces),
            background_video=pil(bgs), mask_video=pil(np.repeat(masks[..., None], 3, 3)),
            prompt_embeds=embeds, height=h, width=w, segment_frame_length=77,
            num_inference_steps=a.steps, mode="replace", prev_segment_conditioning_frames=a.overlap,
            guidance_scale=1.0, generator=torch.Generator(device=DEV).manual_seed(a.seed),
            output_type="np", callback_on_step_end=tick,
        ).frames[0]
    log(f"  generated {len(out)} frames at {w}x{h} ({time.time() - t0:.0f}s, "
        f"peak {torch.cuda.max_memory_allocated() / 2**30:.1f} GiB)")
    del pipe
    torch.cuda.empty_cache()
    return (np.clip(out[:len(poses)], 0, 1) * 255 + 0.5).astype(np.uint8)


def read_as(path, n, w, h, rate):
    """A video as n frames at w x h and the given rate (padded with its last)."""
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-an", "-vf",
                        f"fps={rate},scale={w}:{h}:flags=lanczos", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
                       capture_output=True, check=True)
    v = np.frombuffer(p.stdout, np.uint8).reshape(-1, h, w, 3)[:n]
    if len(v) < n:
        log(f"  {path.name}: {len(v)} frames for {n}; the last one held")
        v = np.concatenate([v, np.repeat(v[-1:], n - len(v), 0)])
    return v


def box_masks(alphas, margin):
    """Where a cloud model's frames may be used: each frame's box around the
    person, `margin` (0..1 of the height) wider all round."""
    n, H, W = alphas.shape
    m = int(margin * H)
    out = np.zeros((n, H, W), np.uint8)
    for i, al in enumerate(alphas):
        b = bbox(al)
        if b is None: continue
        x0, y0, x1, y1 = b
        out[i, max(y0 - m, 0):y1 + m, max(x0 - m, 0):x1 + m] = 255
    return out


# ---- 4. comp: the new person over the source

def color_match(gen, src, keep):
    """Wan's frames shifted to the source's colors: a gain and offset per
    channel, fitted where both show the untouched background (`keep`), one
    for the whole shot (per frame would flicker)."""
    sel = keep[:, ::4, ::4] > 0
    g = gen[:, ::4, ::4][sel].astype(np.float32)
    s = src[:, ::4, ::4][sel].astype(np.float32)
    if len(g) < 1000: return gen
    gain = s.std(0) / np.maximum(g.std(0), 1e-3)
    off = s.mean(0) - g.mean(0) * gain
    log(f"  color: gain {np.round(gain, 3)}, offset {np.round(off, 1)}")
    return np.clip(gen.astype(np.float32) * gain + off, 0, 255).astype(np.uint8)


def composite(src, gen, old_alphas, wan_masks, a):
    """src: the shot (T,H,W,3); gen: Wan's frames at the shot's size; old_alphas:
    the replaced person's matte; wan_masks: where Wan was allowed to paint."""
    n, H, W = src.shape[:3]
    gen = color_match(gen, src, wan_masks == 0)
    # the new person's matte: SAM on the generated first frame, in the old
    # person's box (a little wider): they stand where the old one stood, and
    # the wider box Wan (or the cloud) painted in takes in their neighbors
    first = next((i for i in range(n) if wan_masks[i].any() and bbox(old_alphas[i])), None)
    if first is None: sys.exit("recast.py: the person is in no frame")
    x0, y0, x1, y1 = bbox(old_alphas[first])
    m = int(0.03 * H)
    x0, y0, x1, y1 = max(x0 - m, 0), max(y0 - m, 0), min(x1 + m, W), min(y1 + m, H)
    m0 = pick(gen[first], [], [], [x0 / W, y0 / H, x1 / W, y1 / H])
    cv2.imwrite(str(a.work / "new_pick.jpg"), cv2.cvtColor(
        np.where(m0[..., None] > 0, (gen[first] * 0.4 + np.array([255, 0, 255]) * 0.6).astype(np.uint8), gen[first]),
        cv2.COLOR_RGB2BGR))
    new = np.zeros((n, H, W), np.float32)
    new[first:] = np.stack(matte(list(gen[first:]), m0))
    np.save(a.work / "new_alpha.npy", (new * 255).astype(np.uint8))

    # what comes from Wan: the new person, and where the old one was (their
    # edges a little wider, so none of them shows), feathered; never outside
    # where Wan was allowed to paint
    r = max(3, H // 120)
    grow = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    out = np.empty_like(src)
    for i in range(n):
        old = cv2.dilate(old_alphas[i], grow)
        m = np.maximum(old, new[i])
        m = cv2.GaussianBlur(m, (0, 0), r / 2)
        m = np.minimum(m, cv2.GaussianBlur(wan_masks[i] / 255.0, (0, 0), r / 2).astype(np.float32))[..., None]
        out[i] = (gen[i] * m + src[i] * (1 - m) + 0.5).astype(np.uint8)
    return out, new


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--ref", required=True, action="append")
    ap.add_argument("--backend", choices=["local", *cloud.BACKENDS], default="local")
    ap.add_argument("--res")
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--margin", type=float, default=0.08)
    ap.add_argument("-o", "--out")
    ap.add_argument("--from", dest="start", type=float, default=0)
    ap.add_argument("--len", dest="length", type=float, default=0)
    ap.add_argument("--point", action="append", default=[])
    ap.add_argument("--neg", action="append", default=[])
    ap.add_argument("--box")
    ap.add_argument("--mask")
    ap.add_argument("--max-w", type=int, default=1920)
    ap.add_argument("--area", default="832x480")
    ap.add_argument("--steps", type=int, default=20)
    ap.add_argument("--mask-shape", choices=["box", "body"], default="box")
    ap.add_argument("--quant", default="Q6_K")
    ap.add_argument("--no-relight", action="store_true")
    ap.add_argument("--prompt")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--overlap", type=int, default=1)
    ap.add_argument("--redo", choices=STAGES)
    ap.add_argument("--mov", action="store_true")
    ap.add_argument("--offload", action="store_true")
    ap.add_argument("--ram", type=float, default=20)
    ap.add_argument("--vram", type=float, default=20)
    a = ap.parse_args()
    if not os.environ.get("RECAST_SCOPE") and shutil.which("systemd-run"):
        # into a scope with a memory limit of its own: out of RAM, the kernel
        # kills this and not (as the session's OOM handling does) the terminal
        os.environ["RECAST_SCOPE"] = "1"
        os.execvp("systemd-run", ["systemd-run", "--user", "--scope", "-q", "-p", f"MemoryMax={a.ram}G",
                                  "-p", "MemorySwapMax=0", sys.executable, *sys.argv])
    if DEV.type == "cuda":
        # the GPU also draws the desktop: past this, an out-of-memory error here
        # rather than the compositor losing its memory
        total = torch.cuda.get_device_properties(0).total_memory / 2**30
        torch.cuda.set_per_process_memory_fraction(min(1, a.vram / total))

    src = Path(a.video)
    local = a.backend == "local"
    out = Path(a.out or src.with_suffix(".recast.mp4" if local else f".recast.{a.backend}.mp4"))
    a.work = out.with_suffix(".work")
    a.work.mkdir(parents=True, exist_ok=True)
    redo = STAGES.index(a.redo) if a.redo else len(STAGES)
    fresh = lambda stage, *files: STAGES.index(stage) >= redo or not all((a.work / f).exists() for f in files)

    sw, sh, rate = probe(src)
    k = min(1, a.max_w / sw)
    W, H = int(sw * k) // 2 * 2, int(sh * k) // 2 * 2
    aw, ah = (int(v) for v in a.area.split("x"))
    gw, gh = gen_size(W, H, aw * ah)
    log(f"device {DEV} ({torch.cuda.get_device_name(0) if DEV.type == 'cuda' else 'cpu'}), {W}x{H} @ {rate}, "
        + (f"generating at {gw}x{gh}" if local else f"generating on fal ({a.backend})"))
    frames = np.stack(list(read_frames(src, a.start, a.length, W, H)))
    n = len(frames)
    if n == 0: sys.exit("recast.py: no frames")
    num, _, den = rate.partition("/")
    fps = float(num) / float(den or 1)
    log(f"{n} frames ({n / fps:.1f}s" + (f", {-(-max(n - 1, 1) // 76)} segments of 77)" if local else ")"))
    (a.work / "args.json").write_text(json.dumps({k: str(v) for k, v in vars(a).items()}, indent=1))

    # 1. matte
    t0 = time.time()
    if fresh("matte", "alpha.npy"):
        if a.mask:
            m0 = cv2.resize(cv2.imread(a.mask, cv2.IMREAD_GRAYSCALE), (W, H), interpolation=cv2.INTER_NEAREST)
        else:
            points = [pair(p, 2) for p in a.point] or ([] if a.box else [[0.5, 0.5]])
            m0 = pick(frames[0], points, [pair(p, 2) for p in a.neg], pair(a.box, 4) if a.box else None)
        view = frames[0].copy()
        view[m0 > 0] = (view[m0 > 0] * 0.4 + np.array([255, 0, 255]) * 0.6).astype(np.uint8)
        cv2.imwrite(str(a.work / "pick.jpg"), cv2.cvtColor(view, cv2.COLOR_RGB2BGR))
        np.save(a.work / "alpha.npy", (np.stack(matte(list(frames), m0)) * 255).astype(np.uint8))
        log(f"matte ({time.time() - t0:.0f}s) → {a.work / 'pick.jpg'}")
    alphas = np.load(a.work / "alpha.npy").astype(np.float32) / 255

    # 2. prep: the new person's pictures (ref0.png …: the --ref images, or the
    # best frames of a --ref clip: Kling takes 4, the others 1); for local Wan,
    # its inputs at the generation size; for the cloud, only where its frames
    # may be used
    t0 = time.time()
    if fresh("prep", "mask.npy", "ref0.png"):
        for old in a.work.glob("ref*.png"): old.unlink()
        clips = [r for r in a.ref if Path(r).suffix.lower() in (".mp4", ".mov", ".mkv", ".webm", ".avi")]
        if clips:
            refs = best_refs(Path(clips[0]), pose_models(), 4 if a.backend.startswith("kling") else 1)
        else:
            refs = [cv2.cvtColor(cv2.imread(r), cv2.COLOR_BGR2RGB) for r in a.ref]
        for i, r in enumerate(refs):
            cv2.imwrite(str(a.work / f"ref{i}.png"), cv2.cvtColor(r, cv2.COLOR_RGB2BGR))
        if local:
            small = np.stack([cv2.resize(f, (gw, gh), interpolation=cv2.INTER_AREA) for f in frames])
            small_al = np.stack([cv2.resize(al, (gw, gh), interpolation=cv2.INTER_AREA) for al in alphas])
            p, f, b, m = prep(small, small_al, a.mask_shape, frames)
            for name, arr in [("pose", p), ("face", f), ("bg", b), ("mask", m)]:
                np.save(a.work / f"{name}.npy", arr)
            write_mp4(a.work / "prep.mp4", [grid(*x) for x in zip(p, f, b, m)], rate, crf=20)
        else:
            np.save(a.work / "mask.npy", box_masks(alphas, a.margin))
        log(f"prep ({time.time() - t0:.0f}s) → {a.work}/ref0.png" + (f", {a.work / 'prep.mp4'}" if local else ""))
    masks = np.load(a.work / "mask.npy")
    refs = sorted(a.work.glob("ref*.png"))

    # 3. gen
    t0 = time.time()
    if fresh("gen", "gen.npy"):
        if local:
            a.prompt = a.prompt or PROMPT
            ref = cv2.cvtColor(cv2.imread(str(refs[0])), cv2.COLOR_BGR2RGB)
            poses, faces, bgs = (np.load(a.work / f"{x}.npy") for x in ("pose", "face", "bg"))
            gen = generate(ref, poses, faces, bgs, masks, a)
        else:
            got = a.work / f"gen.{a.backend}.mp4"
            if not got.exists() or a.redo == "gen":
                cx = np.mean([(b[0] + b[2]) / 2 for b in map(bbox, alphas[:: max(1, n // 10)]) if b]) / W
                got = cloud.generate(a.backend, src, a.start, a.length, refs, n / fps, fps, cx, a)
            gen = read_as(got, n, W, H, rate)
        np.save(a.work / "gen.npy", gen)
        log(f"gen ({time.time() - t0:.0f}s)")
    gen = np.load(a.work / "gen.npy")
    write_mp4(out.with_suffix(".raw.mp4"), gen, rate)

    # 4. comp, at the shot's size
    t0 = time.time()
    up = np.stack([cv2.resize(g, (W, H), interpolation=cv2.INTER_LANCZOS4) for g in gen])
    wan_masks = np.stack([cv2.resize(m, (W, H), interpolation=cv2.INTER_NEAREST) for m in masks])
    result, new = composite(frames, up, alphas, wan_masks, a)
    write_mp4(out, result, rate, audio=(src, a.start, a.length))
    half = lambda x: cv2.resize(x, (W // 4 * 2, H // 4 * 2), interpolation=cv2.INTER_AREA)
    write_mp4(out.with_suffix(".compare.mp4"), [np.concatenate([half(s), half(r)], 1) for s, r in zip(frames, result)],
              rate, crf=18)
    if a.mov:
        p = encoder(out.with_suffix(".mov"), W, H, rate,
                    ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16"], "rgba")
        for g, al in zip(up, new):
            p.stdin.write((np.dstack([g * al[..., None] / 255, al]) * 255 + 0.5).astype(np.uint8).tobytes())
        p.stdin.close(); p.wait()
    log(f"comp ({time.time() - t0:.0f}s) → {out}, {out.with_suffix('.compare.mp4')}")


if __name__ == "__main__":
    main()
