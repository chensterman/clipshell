#!/usr/bin/env python3
"""Sample a video and print face boxes, with a MediaPipe outline when it lands."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
import onnxruntime as ort
from mediapipe.tasks.python import BaseOptions, vision

ROOT = Path(__file__).resolve().parent
SCRFD_MODEL = ROOT / "models" / "scrfd_10g_kps.onnx"
LANDMARKER = ROOT / "models" / "face_landmarker.task"
INPUT_SIZE = 640
SCORE = 0.38
NMS = 0.4
TILE_OVERLAP = 120
MIN_SKIN = 0.20
KEYFRAME_MS = 300
MAX_TRACK_SHIFT = 0.55
MAX_TRACK_SCALE = 1.75
FACE_OVAL = (
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
    397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
    172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
)

Detection = dict
LiveFace = dict


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: detect_faces.py <video> <interval-ms>", file=sys.stderr)
        return 2
    source = sys.argv[1]
    interval = int(sys.argv[2])
    if interval <= 0:
        print("interval-ms must be positive", file=sys.stderr)
        return 2
    if not SCRFD_MODEL.is_file() or not LANDMARKER.is_file():
        print("Face models are missing from vision/models.", file=sys.stderr)
        return 1

    probe = probe_video(source)
    detector = Scrfd(str(SCRFD_MODEL))
    landmarker = vision.FaceLandmarker.create_from_options(
        vision.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(LANDMARKER)),
            num_faces=2,
            min_face_detection_confidence=0.25,
            min_face_presence_confidence=0.25,
            running_mode=vision.RunningMode.IMAGE,
        )
    )
    frames: list[dict] = []
    next_ms = 0
    sampled = 0
    expect = max(1, probe["durationMs"] // interval)
    live: list[LiveFace] = []
    last_key_ms = -KEYFRAME_MS
    modes = {"detect": 0, "track": 0, "scan": 0}

    for time_ms, image in read_frames(source, probe):
        if time_ms + 1 < next_ms:
            continue
        detected, live, last_key_ms, mode = sample_faces(
            image, time_ms, detector, landmarker, live, last_key_ms
        )
        modes[mode] = modes.get(mode, 0) + 1
        frames.append({"t": time_ms, "boxes": [public_box(box) for box in detected]})
        sampled += 1
        next_ms += interval
        if sampled % 50 == 0 or sampled == 1:
            print(f"faces {sampled}/{expect} t={time_ms}ms {mode}", file=sys.stderr, flush=True)
    print(
        f"faces done detect={modes['detect']} track={modes['track']} scan={modes['scan']}",
        file=sys.stderr,
        flush=True,
    )

    landmarker.close()
    if not frames:
        print("Video has no frames.", file=sys.stderr)
        return 1
    json.dump(
        {
            "width": probe["width"],
            "height": probe["height"],
            "durationMs": probe["durationMs"],
            "frames": frames,
        },
        sys.stdout,
        separators=(",", ":"),
    )
    return 0


def probe_video(source: str) -> dict:
    raw = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,avg_frame_rate",
            "-show_entries", "format=duration",
            "-of", "json", source,
        ],
        text=True,
    )
    data = json.loads(raw)
    stream = data["streams"][0]
    num, den = stream["avg_frame_rate"].split("/")
    fps = float(num) / float(den)
    duration_ms = int(round(float(data["format"]["duration"]) * 1000))
    return {"width": int(stream["width"]), "height": int(stream["height"]), "fps": fps, "durationMs": duration_ms}


def read_frames(source: str, probe: dict):
    width, height, fps = probe["width"], probe["height"], probe["fps"]
    frame_bytes = width * height * 3
    proc = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", source, "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    index = 0
    try:
        while True:
            raw = proc.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            image = np.frombuffer(raw, np.uint8).reshape((height, width, 3)).copy()
            yield int(round((index / fps) * 1000)), image
            index += 1
    finally:
        proc.stdout.close()
        proc.wait()
        if proc.returncode not in (0, None) and index == 0:
            err = proc.stderr.read().decode() if proc.stderr else ""
            raise RuntimeError(err or "ffmpeg could not decode the video.")


class Scrfd:
    def __init__(self, model: str):
        options = ort.SessionOptions()
        options.log_severity_level = 3
        providers = ["CPUExecutionProvider"]
        available = ort.get_available_providers()
        if "CoreMLExecutionProvider" in available:
            providers = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        try:
            self.session = ort.InferenceSession(model, sess_options=options, providers=providers)
        except Exception:
            self.session = ort.InferenceSession(model, sess_options=options, providers=["CPUExecutionProvider"])
        self.input_name = self.session.get_inputs()[0].name
        self.output_names = [item.name for item in self.session.get_outputs()]
        self.fmc = 3
        self.strides = (8, 16, 32)
        self.num_anchors = 2
        self.center_cache: dict[tuple[int, int, int], np.ndarray] = {}

    def detect(self, image: np.ndarray, thresh: float = SCORE, tiled: bool = True) -> list[Detection]:
        height, width = image.shape[:2]
        found = self._detect_view(image, thresh)
        if tiled and min(width, height) >= 400:
            for x0, y0, x1, y1 in tiles(width, height):
                crop = image[y0:y1, x0:x1]
                for box in self._detect_view(crop, thresh):
                    found.append(shift(box, x0, y0))
        return finish(found, width, height)

    def _detect_view(self, image: np.ndarray, thresh: float) -> list[Detection]:
        input_size = (INPUT_SIZE, INPUT_SIZE)
        im_ratio = float(image.shape[0]) / image.shape[1]
        model_ratio = float(input_size[1]) / input_size[0]
        if im_ratio > model_ratio:
            new_height = input_size[1]
            new_width = int(new_height / im_ratio)
        else:
            new_width = input_size[0]
            new_height = int(new_width * im_ratio)
        det_scale = float(new_height) / image.shape[0]
        resized = cv2.resize(image, (max(1, new_width), max(1, new_height)))
        det_img = np.zeros((input_size[1], input_size[0], 3), dtype=np.uint8)
        det_img[: resized.shape[0], : resized.shape[1], :] = resized
        blob = cv2.dnn.blobFromImage(det_img, 1.0 / 128, input_size, (127.5, 127.5, 127.5), swapRB=True)
        try:
            outs = self.session.run(self.output_names, {self.input_name: blob})
        except Exception:
            self.session.set_providers(["CPUExecutionProvider"])
            outs = self.session.run(self.output_names, {self.input_name: blob})
        scores_list: list[np.ndarray] = []
        boxes_list: list[np.ndarray] = []
        marks_list: list[np.ndarray] = []
        input_height, input_width = blob.shape[2], blob.shape[3]
        for idx, stride in enumerate(self.strides):
            scores = outs[idx]
            bbox_preds = outs[idx + self.fmc] * stride
            kps_preds = outs[idx + self.fmc * 2] * stride
            height, width = input_height // stride, input_width // stride
            centers = self._centers(height, width, stride)
            pos = np.where(scores.reshape(-1) >= thresh)[0]
            if pos.size == 0:
                continue
            boxes = distance2bbox(centers, bbox_preds)[pos] / det_scale
            marks = distance2kps(centers, kps_preds)[pos] / det_scale
            scores_list.append(scores.reshape(-1)[pos])
            boxes_list.append(boxes)
            marks_list.append(marks.reshape((-1, 5, 2)))
        if not scores_list:
            return []
        scores = np.concatenate(scores_list)
        boxes = np.concatenate(boxes_list)
        marks = np.concatenate(marks_list)
        order = scores.argsort()[::-1]
        found: list[Detection] = []
        for index in order:
            x1, y1, x2, y2 = (float(v) for v in boxes[index])
            w, h = x2 - x1, y2 - y1
            if w < 16 or h < 16:
                continue
            found.append(
                {
                    "x": x1,
                    "y": y1,
                    "w": w,
                    "h": h,
                    "score": float(scores[index]),
                    "landmarks": [(float(x), float(y)) for x, y in marks[index]],
                }
            )
        return found

    def _centers(self, height: int, width: int, stride: int) -> np.ndarray:
        key = (height, width, stride)
        cached = self.center_cache.get(key)
        if cached is not None:
            return cached
        centers = np.stack(np.mgrid[:height, :width][::-1], axis=-1).astype(np.float32)
        centers = (centers * stride).reshape((-1, 2))
        if self.num_anchors > 1:
            centers = np.stack([centers] * self.num_anchors, axis=1).reshape((-1, 2))
        self.center_cache[key] = centers
        return centers


def finish(found: list[Detection], width: int, height: int) -> list[Detection]:
    kept = []
    for box in nms(found):
        if not keep_box(box, width, height):
            continue
        clipped = clip_det(box, width, height)
        if clipped is None:
            continue
        kept.append(clipped)
    return kept


def tiles(width: int, height: int) -> list[tuple[int, int, int, int]]:
    overlap = TILE_OVERLAP
    mid_x, mid_y = width // 2, height // 2
    return [
        (0, 0, min(width, mid_x + overlap), min(height, mid_y + overlap)),
        (max(0, mid_x - overlap), 0, width, min(height, mid_y + overlap)),
        (0, max(0, mid_y - overlap), min(width, mid_x + overlap), height),
        (max(0, mid_x - overlap), max(0, mid_y - overlap), width, height),
    ]


def outline_boxes(image: np.ndarray, found: list[Detection], landmarker: vision.FaceLandmarker) -> list[dict]:
    height, width = image.shape[:2]
    boxes = []
    for box in found:
        contour = outline(image, box, landmarker)
        confirmed = bool(contour and contour_fits(contour, box))
        if not plausible(image, box, confirmed):
            continue
        if confirmed:
            x, y, w, h = bounds(contour, width, height, 0.28)
        else:
            contour = None
            x, y, w, h = expand(box, width, height, 0.28)
        item: dict = {"x": x, "y": y, "w": w, "h": h, "score": box["score"]}
        if contour:
            item["contour"] = contour
        boxes.append(item)
    return boxes


def keep_box(box: Detection, width: int, height: int) -> bool:
    aspect = box["w"] / max(box["h"], 1.0)
    if aspect < 0.32 or aspect > 2.8:
        return False
    if box["w"] * box["h"] > width * height * 0.72:
        return False
    return box["score"] >= SCORE


def plausible(image: np.ndarray, box: Detection, confirmed: bool) -> bool:
    if skin_fraction(image, box) < MIN_SKIN:
        return False
    spread_w, spread_h = landmark_spread(box)
    if (
        not confirmed
        and box["score"] < 0.60
        and spread_w < 0.30
        and spread_h < 0.30
        and (min(box["w"], box["h"]) >= 280 or box["w"] * box["h"] >= 90000)
    ):
        return False
    return True


def skin_fraction(image: np.ndarray, box: Detection) -> float:
    height, width = image.shape[:2]
    x0 = max(0, int(box["x"]))
    y0 = max(0, int(box["y"]))
    x1 = min(width, int(box["x"] + box["w"]))
    y1 = min(height, int(box["y"] + box["h"]))
    crop = image[y0:y1, x0:x1]
    if crop.size == 0:
        return 0.0
    ycrcb = cv2.cvtColor(crop, cv2.COLOR_BGR2YCrCb)
    mask = cv2.inRange(ycrcb, (0, 133, 77), (255, 173, 127))
    return float(mask.mean() / 255.0)


def landmark_spread(box: Detection) -> tuple[float, float]:
    marks = box.get("landmarks") or []
    if len(marks) < 5:
        return 1.0, 1.0
    xs = [point[0] for point in marks]
    ys = [point[1] for point in marks]
    return (max(xs) - min(xs)) / max(box["w"], 1.0), (max(ys) - min(ys)) / max(box["h"], 1.0)


def public_box(box: dict) -> dict:
    item = {"x": int(box["x"]), "y": int(box["y"]), "w": int(box["w"]), "h": int(box["h"])}
    if box.get("contour"):
        item["contour"] = box["contour"]
    return item


def nms(boxes: list[Detection]) -> list[Detection]:
    kept: list[Detection] = []
    for box in sorted(boxes, key=lambda item: item["score"], reverse=True):
        if any(iou(box, other) >= 0.35 or (contains_center(other, box) and iou(box, other) >= 0.15) for other in kept):
            continue
        kept.append(box)
    return kept


def iou(a: Detection, b: Detection) -> float:
    x0 = max(a["x"], b["x"])
    y0 = max(a["y"], b["y"])
    x1 = min(a["x"] + a["w"], b["x"] + b["w"])
    y1 = min(a["y"] + a["h"], b["y"] + b["h"])
    overlap = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    union = a["w"] * a["h"] + b["w"] * b["h"] - overlap
    return 0.0 if union <= 0 else overlap / union


def contains_center(outer: Detection, inner: Detection) -> bool:
    cx = inner["x"] + inner["w"] / 2
    cy = inner["y"] + inner["h"] / 2
    return outer["x"] <= cx <= outer["x"] + outer["w"] and outer["y"] <= cy <= outer["y"] + outer["h"]


def clip_det(box: Detection, width: int, height: int) -> Detection | None:
    x0 = max(0.0, box["x"])
    y0 = max(0.0, box["y"])
    x1 = min(float(width), box["x"] + box["w"])
    y1 = min(float(height), box["y"] + box["h"])
    if x1 - x0 < 16 or y1 - y0 < 16:
        return None
    visible = (x1 - x0) * (y1 - y0)
    if visible < box["w"] * box["h"] * 0.28:
        return None
    clipped = dict(box)
    clipped.update({"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0})
    clipped["landmarks"] = [
        (min(max(px, 0.0), width - 1.0), min(max(py, 0.0), height - 1.0)) for px, py in box.get("landmarks") or []
    ]
    return clipped


def shift(box: Detection, dx: int, dy: int) -> Detection:
    moved = dict(box)
    moved["x"] = box["x"] + dx
    moved["y"] = box["y"] + dy
    moved["landmarks"] = [(x + dx, y + dy) for x, y in box.get("landmarks") or []]
    return moved


def distance2bbox(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    x1 = points[:, 0] - distance[:, 0]
    y1 = points[:, 1] - distance[:, 1]
    x2 = points[:, 0] + distance[:, 2]
    y2 = points[:, 1] + distance[:, 3]
    return np.stack([x1, y1, x2, y2], axis=-1)


def distance2kps(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    preds = []
    for i in range(0, distance.shape[1], 2):
        preds.append(points[:, i % 2] + distance[:, i])
        preds.append(points[:, i % 2 + 1] + distance[:, i + 1])
    return np.stack(preds, axis=-1)


def outline(image: np.ndarray, box: Detection, landmarker: vision.FaceLandmarker) -> list[dict] | None:
    found = outline_crop(image, box, landmarker, 0.9, 640)
    if found:
        return found
    return outline_crop(image, box, landmarker, 1.25, 960)


def outline_crop(
    image: np.ndarray,
    box: Detection,
    landmarker: vision.FaceLandmarker,
    pad: float,
    max_edge: int,
) -> list[dict] | None:
    height, width = image.shape[:2]
    x, y, w, h = box["x"], box["y"], box["w"], box["h"]
    x0 = max(0, int(x - w * pad))
    y0 = max(0, int(y - h * pad))
    x1 = min(width, int(x + w * (1 + pad)))
    y1 = min(height, int(y + h * (1 + pad)))
    crop = image[y0:y1, x0:x1]
    if crop.size == 0:
        return None
    view = crop
    scale = 1.0
    edge = max(crop.shape[0], crop.shape[1])
    if edge > max_edge:
        scale = max_edge / edge
        view = cv2.resize(crop, (max(1, int(round(crop.shape[1] * scale))), max(1, int(round(crop.shape[0] * scale)))))
    rgb = cv2.cvtColor(view, cv2.COLOR_BGR2RGB)
    result = landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
    if not result.face_landmarks:
        return None
    chosen = None
    best = 1e9
    target = (x + w / 2, y + h / 2)
    for landmarks in result.face_landmarks:
        points = []
        for index in FACE_OVAL:
            mark = landmarks[index]
            px = x0 + (mark.x * view.shape[1]) / scale
            py = y0 + (mark.y * view.shape[0]) / scale
            points.append((px, py))
        cx = sum(point[0] for point in points) / len(points)
        cy = sum(point[1] for point in points) / len(points)
        if not (x - w * 0.25 <= cx <= x + w * 1.25 and y - h * 0.25 <= cy <= y + h * 1.25):
            continue
        dist = (cx - target[0]) ** 2 + (cy - target[1]) ** 2
        if dist < best:
            best = dist
            chosen = points
    if chosen is None:
        return None
    return grow_contour(chosen, width, height)


def contour_fits(contour: list[dict], box: Detection) -> bool:
    xs = [point["x"] for point in contour]
    ys = [point["y"] for point in contour]
    area = max(1, max(xs) - min(xs)) * max(1, max(ys) - min(ys))
    if area > box["w"] * box["h"] * 1.8:
        return False
    if max(xs) - min(xs) < box["w"] * 0.38 or max(ys) - min(ys) < box["h"] * 0.42:
        return False
    cx = sum(xs) / len(xs)
    cy = sum(ys) / len(ys)
    marks = box.get("landmarks") or []
    if marks:
        mx = sum(point[0] for point in marks) / len(marks)
        my = sum(point[1] for point in marks) / len(marks)
    else:
        mx = box["x"] + box["w"] / 2
        my = box["y"] + box["h"] / 2
    if abs(cx - mx) > box["w"] * 0.35 or abs(cy - my) > box["h"] * 0.35:
        return False
    outside = 0
    for point in contour:
        if not (
            box["x"] - box["w"] * 0.28 <= point["x"] <= box["x"] + box["w"] * 1.28
            and box["y"] - box["h"] * 0.28 <= point["y"] <= box["y"] + box["h"] * 1.28
        ):
            outside += 1
    return outside <= len(contour) * 0.2


def bounds(contour: list[dict], width: int, height: int, pad: float) -> tuple[int, int, int, int]:
    xs = [point["x"] for point in contour]
    ys = [point["y"] for point in contour]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    return expand({"x": x0, "y": y0, "w": max(1, x1 - x0), "h": max(1, y1 - y0)}, width, height, pad)


def expand(box: Detection, width: int, height: int, pad: float) -> tuple[int, int, int, int]:
    x, y, w, h = box["x"], box["y"], box["w"], box["h"]
    nx = x - w * pad
    ny = y - h * pad
    nw = w * (1 + 2 * pad)
    nh = h * (1 + 2 * pad)
    x0 = int(max(0, min(width - 1, round(nx))))
    y0 = int(max(0, min(height - 1, round(ny))))
    x1 = int(max(x0 + 1, min(width, round(nx + nw))))
    y1 = int(max(y0 + 1, min(height, round(ny + nh))))
    return x0, y0, x1 - x0, y1 - y0


def sample_faces(
    image: np.ndarray,
    time_ms: int,
    detector: Scrfd,
    landmarker: vision.FaceLandmarker,
    live: list[LiveFace],
    last_key_ms: int,
) -> tuple[list[dict], list[LiveFace], int, str]:
    due = time_ms - last_key_ms >= KEYFRAME_MS
    if live and not due:
        tracked = track_faces(image, live)
        if tracked is not None and not new_face(image, detector, tracked):
            return tracked, tracked, last_key_ms, "track"
    elif not live and not due:
        if not detector.detect(image, tiled=False):
            return [], [], last_key_ms, "scan"
    detected = outline_boxes(image, detector.detect(image), landmarker)
    return detected, start_tracks(image, detected), time_ms, "detect"


def start_tracks(image: np.ndarray, boxes: list[dict]) -> list[LiveFace]:
    live: list[LiveFace] = []
    height, width = image.shape[:2]
    for box in boxes:
        init = track_window(box, width, height)
        tracker = None
        if init is not None:
            try:
                tracker = cv2.TrackerCSRT_create()
                tracker.init(image, init)
            except cv2.error:
                tracker = None
        item: LiveFace = {
            "x": box["x"],
            "y": box["y"],
            "w": box["w"],
            "h": box["h"],
            "score": box.get("score", 1.0),
            "tracker": tracker,
        }
        if box.get("contour"):
            item["contour"] = box["contour"]
        live.append(item)
    return live


def track_faces(image: np.ndarray, live: list[LiveFace]) -> list[LiveFace] | None:
    height, width = image.shape[:2]
    tracked: list[LiveFace] = []
    for face in live:
        tracker = face.get("tracker")
        if tracker is None:
            return None
        ok, raw = tracker.update(image)
        if not ok:
            return None
        moved = {
            "x": float(raw[0]),
            "y": float(raw[1]),
            "w": float(raw[2]),
            "h": float(raw[3]),
            "score": face.get("score", 1.0),
        }
        clipped = clip_det(moved, width, height)
        if clipped is None or not track_sane(face, clipped) or skin_fraction(image, clipped) < MIN_SKIN:
            return None
        item: LiveFace = {
            "x": int(round(clipped["x"])),
            "y": int(round(clipped["y"])),
            "w": int(round(clipped["w"])),
            "h": int(round(clipped["h"])),
            "score": face.get("score", 1.0),
            "tracker": face["tracker"],
        }
        if face.get("contour"):
            item["contour"] = warp_contour(face["contour"], face, item, width, height)
        tracked.append(item)
    return tracked


def new_face(image: np.ndarray, detector: Scrfd, live: list[LiveFace]) -> bool:
    for box in detector.detect(image, tiled=False):
        if all(iou(box, face) < 0.22 and not contains_center(face, box) for face in live):
            return True
    return False


def track_sane(prev: LiveFace, box: Detection) -> bool:
    if box["w"] < 16 or box["h"] < 16:
        return False
    scale_w = box["w"] / max(prev["w"], 1.0)
    scale_h = box["h"] / max(prev["h"], 1.0)
    if min(scale_w, scale_h) < 1 / MAX_TRACK_SCALE or max(scale_w, scale_h) > MAX_TRACK_SCALE:
        return False
    dx = abs((box["x"] + box["w"] / 2) - (prev["x"] + prev["w"] / 2))
    dy = abs((box["y"] + box["h"] / 2) - (prev["y"] + prev["h"] / 2))
    limit = MAX_TRACK_SHIFT * max(prev["w"], prev["h"], 1.0)
    return dx <= limit and dy <= limit


def track_window(box: dict, width: int, height: int) -> tuple[int, int, int, int] | None:
    x = int(max(0, min(width - 2, round(box["x"]))))
    y = int(max(0, min(height - 2, round(box["y"]))))
    w = int(max(2, min(width - x, round(box["w"]))))
    h = int(max(2, min(height - y, round(box["h"]))))
    if w < 16 or h < 16:
        return None
    return x, y, w, h


def grow_contour(points: list[tuple[float, float]], width: int, height: int) -> list[dict]:
    cx = sum(point[0] for point in points) / len(points)
    cy = sum(point[1] for point in points) / len(points)
    grown = []
    for px, py in points:
        gx = cx + (px - cx) * 1.22
        gy = cy + (py - cy) * 1.30
        if py < cy:
            gy -= (cy - py) * 0.16
        grown.append(
            {
                "x": int(max(0, min(width - 1, round(gx)))),
                "y": int(max(0, min(height - 1, round(gy)))),
            }
        )
    return grown


def warp_contour(contour: list[dict], prev: dict, box: dict, width: int, height: int) -> list[dict]:
    sx = box["w"] / max(prev["w"], 1.0)
    sy = box["h"] / max(prev["h"], 1.0)
    warped = []
    for point in contour:
        x = box["x"] + (point["x"] - prev["x"]) * sx
        y = box["y"] + (point["y"] - prev["y"]) * sy
        warped.append(
            {
                "x": int(max(0, min(width - 1, round(x)))),
                "y": int(max(0, min(height - 1, round(y)))),
            }
        )
    return warped


if __name__ == "__main__":
    raise SystemExit(main())
