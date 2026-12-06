"""recast.py's generation step on fal.ai instead of the local GPU. The shot
(the part being recast) is uploaded with the new person's pictures; what comes
back is the whole frame redone, which recast.py's comp step treats like Wan's
local output: only the new person is kept, over the source.

Prices as fal listed them in December 2026 (per second of the shot):
  kling      Kling O1 video edit, pro             $0.168/s, shots 3-10 s
  kling-std  Kling O1 video edit, standard        $0.126/s, shots 3-10 s
  h3         MiniMax H3 Max Recast, 768p | 1080p  $0.085 | $0.17/s output (5 s at
             least) + ~$0.15/s for the input video; shots 5-30 s
  wan        Wan 2.2 Animate replace, 480p..720p  $0.04..$0.08 per 16 frames
             (a 25 fps shot: $0.0625..$0.125/s); fal removes it on 2027-01-04

Needs FAL_KEY in the environment.
"""
import json, os, subprocess, sys, urllib.request
from pathlib import Path

BACKENDS = {
    "kling": "fal-ai/kling-video/o1/video-to-video/edit",
    "kling-std": "fal-ai/kling-video/o1/standard/video-to-video/edit",
    "h3": "minimax/h3-max/recast",
    "wan": "fal-ai/wan/v2.2-14b/animate/replace",
}
LIMITS = {"kling": (3, 10.05), "kling-std": (3, 10.05), "h3": (5, 30), "wan": (0, 120)}


def cost(backend, secs, fps, res):
    if backend == "kling": return 0.168 * secs
    if backend == "kling-std": return 0.126 * secs
    if backend == "h3":
        out = max(secs, 5) * (0.17 if res == "1080P" else 0.085)
        tokens = max(secs, 2.5) * 6750
        return out + max(tokens - 4096, 0) / 1000 * 0.022
    if backend == "wan":
        return secs * fps / 16 * {"480p": 0.04, "580p": 0.06, "720p": 0.08}[res]


def where(box_x):
    """Which one, in words, from the middle of their box (0..1 across)."""
    return "on the left" if box_x < 0.38 else "on the right" if box_x > 0.62 else "in the middle"


def default_prompt(backend, box_x):
    who = f"the person {where(box_x)}"
    if backend.startswith("kling"):
        return (f"Replace {who} in @Video1 with @Element1, keeping their exact movements, expressions, "
                f"timing and the camera. Leave everyone and everything else in the video unchanged.")
    if backend == "h3":
        return f"Recast {who} as the person in the reference photo. Leave everyone else unchanged."
    return None


def clip(src, start, length, out, min_h):
    """The shot as an H.264 mp4 the services take (Kling: 720 px or more)."""
    cmd = ["ffmpeg", "-v", "error", "-y"]
    if start: cmd += ["-ss", str(start)]
    cmd += ["-i", str(src)]
    if length: cmd += ["-t", str(length)]
    cmd += ["-vf", f"scale=-2:'max({min_h},ih)':flags=lanczos", "-c:v", "libx264", "-crf", "14",
            "-preset", "slow", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", str(out)]
    subprocess.run(cmd, check=True)


def generate(backend, src, start, length, refs, secs, fps, box_x, a):
    """Uploads, runs, downloads; returns the path of the video that came back.
    Each request and its result are kept in a.work, and a result already
    there is used again rather than paid for twice."""
    import fal_client
    if not os.environ.get("FAL_KEY"): sys.exit("recast.py: set FAL_KEY (fal.ai → Settings → API keys)")
    lo, hi = LIMITS[backend]
    if not lo <= secs <= hi:
        sys.exit(f"recast.py: {backend} takes shots of {lo}-{hi} s; this one is {secs:.2f} s (--from/--len)")
    res = a.res or {"h3": "768P", "wan": "480p"}.get(backend)
    usd = cost(backend, secs, fps, res)
    prompt = a.prompt or default_prompt(backend, box_x)
    print(f"{backend} ({BACKENDS[backend]}){f', {res}' if res else ''}: {secs:.1f} s, about ${usd:.2f}", flush=True)
    if prompt: print(f"  prompt: {prompt}", flush=True)
    if not a.yes:
        if not sys.stdin.isatty(): sys.exit("recast.py: not submitting without --yes (it costs money)")
        if input("  submit? [y/N] ").strip().lower() != "y": sys.exit("recast.py: not submitted")

    shot = a.work / "shot.mp4"
    clip(src, start, length, shot, 720 if backend.startswith("kling") else 0)
    up = lambda p: fal_client.upload_file(str(p))
    video_url = up(shot)
    ref_urls = [up(r) for r in refs]
    if backend.startswith("kling"):
        args = {"prompt": prompt, "video_url": video_url, "keep_audio": False,
                "elements": [{"frontal_image_url": ref_urls[0], "reference_image_urls": (ref_urls[1:] or ref_urls)[:3]}]}
    elif backend == "h3":
        args = {"video_url": video_url, "reference_image_urls": ref_urls[:1], "prompt": prompt, "resolution": res,
                "seed": a.seed}
    else:
        args = {"video_url": video_url, "image_url": ref_urls[0], "resolution": res, "seed": a.seed,
                "num_inference_steps": a.steps, "video_quality": "maximum"}
    (a.work / f"request.{backend}.json").write_text(json.dumps({"endpoint": BACKENDS[backend], **args}, indent=1))

    def update(s):
        for l in getattr(s, "logs", None) or []:
            print(f"  {l.get('message', l)}", flush=True)
        if type(s).__name__ == "Queued": print(f"  queued, position {s.position}", flush=True)

    result = fal_client.subscribe(BACKENDS[backend], arguments=args, with_logs=True, on_queue_update=update)
    (a.work / f"result.{backend}.json").write_text(json.dumps(result, indent=1))
    out = a.work / f"gen.{backend}.mp4"
    urllib.request.urlretrieve(result["video"]["url"], out)
    return out
