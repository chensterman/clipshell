#!/usr/bin/env python3
"""Paint blurred-face mask frames from NDJSON shapes and write raw gray video."""

from __future__ import annotations

import json
import sys

import cv2
import numpy as np


def main() -> int:
    header = json.loads(sys.stdin.readline())
    width = int(header["width"])
    height = int(header["height"])
    dilate = max(1, int(round(header["dilate"])))
    feather = max(1, int(round(header["feather"])))
    total = int(header["frames"])
    grow = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dilate * 2 + 1, dilate * 2 + 1))
    soft = feather * 2 + 1

    for index in range(total):
        shapes = json.loads(sys.stdin.readline())
        mask = np.zeros((height, width), np.uint8)
        for shape in shapes:
            if shape["kind"] == "polygon":
                points = np.array([[int(round(point["x"])), int(round(point["y"]))] for point in shape["points"]], np.int32)
                if len(points) >= 3:
                    cv2.fillPoly(mask, [points], 255)
                continue
            cx = int(round(shape["x"] + shape["w"] / 2))
            cy = int(round(shape["y"] + shape["h"] / 2))
            rx = max(1, int(round(shape["w"] / 2)))
            ry = max(1, int(round(shape["h"] / 2)))
            cv2.ellipse(mask, (cx, cy), (rx, ry), 0, 0, 360, 255, -1)
        if shapes:
            mask = cv2.dilate(mask, grow)
            mask = cv2.blur(mask, (soft, soft))
        sys.stdout.buffer.write(mask.tobytes())
        if index == 0 or (index + 1) % 50 == 0 or index + 1 == total:
            print(f"mask {index + 1}/{total}", file=sys.stderr, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
