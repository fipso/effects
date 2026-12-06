Wan 2.2 Animate's pose preprocessing, as it is in
https://github.com/Wan-Video/Wan2.2 (`wan/modules/animate/preprocess/`, commit
1ea34ff), Apache 2.0 (LICENSE). Copied rather than reimplemented: Wan Animate
was trained on skeletons drawn exactly this way (`draw_aapose_by_meta_new`),
and face crops cut this way (`get_face_bboxes`), so recast.py uses the same
code. Its models (YOLOv10m, ViTPose-H wholebody, ONNX) are downloaded from
Wan-AI/Wan2.2-Animate-14B and run on the CPU.
