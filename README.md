# Clipshell

<img src="apps/preview/public/logo.svg" width="48" height="48" alt="Clipshell">

Clipshell is a local editor for short video. The cut lives in `reel.yaml`, and a coding agent changes the video by editing that file. The browser plays the result: the frame, the captions, and the face boxes. When you click around in the preview, it records the playhead and the current selection in `.clip/session.json`, and the page shows that same selection so you can copy it for the agent.

Speech and faces are indexed on this machine, and the media never has to leave disk for an edit.

## Architecture

`clip` reads `reel.yaml`, and the commands that change a cut write that same file back. Indexing then splits. Captions and jump cuts come from a word index built by ffmpeg and whisper.cpp, while face detection is a separate SCRFD and MediaPipe pass that writes tracks and stills. Render reads the reel plus both indexes and burns an mp4. The preview reads the same inputs. Clicking the timeline only stores the playhead and selection in `.clip/session.json`. Dragging a caption, or changing its font, color, or size, writes that look back into the caption track. Selecting a word on the timeline lets you correct its text. Undo, or Command-Z, steps back through those preview writes. Choosing Blur or Keep on a face writes `blur_faces` or `keep_faces`, and that blur shows in the preview as well as in the render. The preview can hide face boxes, hide the blur, show safe zones, and change the blur size. Dragging a clip's edge trims its source range, and the gain and speed sliders above the timeline write those fields for the clip under the playhead. Split, or the S key, cuts the clip under the playhead in two. An audio track, when the reel has one, uses the same edges and sliders and mixes under the picture without making the story longer.

```mermaid
flowchart TB
  agent["Coding agent"] -->|edits the cut| yaml["reel.yaml"]

  subgraph speech ["Captions and jump cuts"]
    direction LR
    wav["ffmpeg\naudio and silence"] --> whisper["whisper.cpp\nword timings"] --> words["word index"]
    words --> karaoke["captions\nkaraoke lines"]
    words --> tight["tighten\ncut pauses"]
  end

  subgraph faces ["Face detection"]
    direction LR
    vision["SCRFD + MediaPipe\ndetect and outline"] --> tracks["face index\nand stills"]
  end

  subgraph burn ["Render"]
    direction LR
    plan["cuts, follow,\nblur, captions"] --> enc["ffmpeg"] --> mp4["mp4"]
  end

  subgraph view ["Preview"]
    direction LR
    page["frame, captions,\nfaces, timeline"] -->|playhead and selection| session["session.json"]
  end

  yaml --> wav
  yaml --> vision
  yaml --> plan
  yaml --> page
  karaoke -->|writes lines| yaml
  tight -->|rewrites clips| yaml
  words --> plan
  tracks -->|follow and blur| plan
  words --> page
  tracks --> page

  classDef speech fill:#3a2a22,stroke:#e7b089,color:#f4efe6
  classDef face fill:#1e3328,stroke:#9dceb4,color:#f4efe6
  classDef burn fill:#2c2824,stroke:#f4efe6,color:#f4efe6
  classDef view fill:#1c2430,stroke:#b9c6d6,color:#f4efe6

  class wav,whisper,words,karaoke,tight speech
  class vision,tracks face
  class plan,enc,mp4 burn
  class page,session view

  style speech fill:#2a211c,stroke:#e7b089,color:#f4efe6
  style faces fill:#18241e,stroke:#9dceb4,color:#f4efe6
  style burn fill:#241f1c,stroke:#f4efe6,color:#f4efe6
  style view fill:#1a2028,stroke:#b9c6d6,color:#f4efe6
```

## Layout

| Path | Role |
| --- | --- |
| `packages/schema` | Zod schema for `reel.yaml`. Times are integer milliseconds. |
| `packages/compile` | Checks the timeline, plans the ffmpeg command, groups karaoke lines, and follows or blurs faces. |
| `packages/cli` | The `clip` commands. Shells out to ffmpeg, whisper.cpp, and the face detector. |
| `apps/preview` | Vite and React page: frame, transport, and timeline. |
| `vision/detect_faces.py` | Samples frames every 100 ms. About every 300 ms it runs SCRFD on the full frame and overlapping tiles, then a MediaPipe outline when it lands. Between those keyframes it tracks each face with CSRT, warps the last outline with the box, and runs a cheap full-frame scan so a newly appeared face forces another tiled detection. Tracks shorter than five samples are dropped. The blur mask uses the outline together with a padded box, then grows before it is feathered. The first face index creates `vision/.venv`, installs the detector packages, and downloads the model files into `vision/models`. |

A project folder looks like this. Anything under `.clip/` or `renders/` is generated and gitignored.

```
project/
  reel.yaml
  media/call.mp4
  media/song.mp3
  .clip/index/call.words.json
  .clip/index/call.faces.json
  .clip/faces/call/f1.jpg
  .clip/session.json
  renders/preview.mp4
```

## A reel

There is one video track, and clips are hard cuts. You can add a caption track and one audio track on the same timeline. Those extra tracks do not make the video longer. `preset` chooses the frame, and an explicit `size` overrides that choice.

| Preset | Size |
| --- | --- |
| `reel` | 1080×1920 |
| `portrait` | 1080×1350 |
| `square` | 1080×1080 |
| `landscape` | 1920×1080 |

```yaml
version: 1
preset: landscape
fps: 30
assets:
  call:
    src: media/call.mp4
  song:
    src: media/song.mp3
tracks:
  - id: story
    kind: video
    clips:
      - id: c1
        asset: call
        srcInMs: 0
        srcOutMs: 12000
        reframe:
          follow: face:f1
  - id: captions
    kind: caption
    style: karaoke
    lines: []
  - id: bed
    kind: audio
    clips:
      - id: music
        asset: song
        srcInMs: 0
        srcOutMs: 12000
        gain: 0.4
effects:
  - kind: blur_faces
    tracks: [face:f2]
  - kind: keep_faces
    tracks: [face:f1]
```

Asset paths have to stay inside the project. An audio asset can be an MP3, WAV, M4A, AAC, or OGG file. The preview trims that clip and sets its gain and speed the same way as a video clip, and render mixes it under the picture. `face:f1` is a track id from that asset's face index, which comes from detection and tracking rather than a database of people. `blur_faces` masks the tracks you list, `keep_faces` leaves those tracks sharp, and you can switch a face between those two from the preview. The left rail lists every indexed face with its still, first appearance, and Blur or Keep, plus bulk actions for unnamed faces. `reframe.follow` pans the frame to one of them. Faces you never name are left as they are.

## Commands

From the repo root, after `pnpm install`:

```sh
pnpm clip check reel.yaml
pnpm clip index reel.yaml
pnpm clip captions reel.yaml
pnpm clip tighten reel.yaml
pnpm clip preview reel.yaml
pnpm clip render reel.yaml
```

- **check** validates the file and reports missing media or indexes.
- **index** writes a word index and a face index for each video asset. Audio-only files are left as they are. Pass `--force` to rebuild, or `--model` to point at a different GGML file.
- **captions** maps indexed words onto the timeline and writes karaoke lines back into `reel.yaml`. Lines break at about four words.
- **tighten** jump-cuts silences longer than `--min-silence-ms` (default 400) by rewriting clip bounds. `--dry-run` prints the plan.
- **preview** serves the browser UI and refreshes when `reel.yaml` or `.clip/index` changes. Missing indexes and check issues show on the page, and Index now runs the same scan as `clip index`.
- **render** burns a file with ffmpeg. `--profile preview` is half resolution and `--profile final` is the project size, written to `renders/preview.mp4` unless you pass `--out`. Face blur is painted a frame at a time with OpenCV and piped into ffmpeg, so the render does not write a full-size mask file. The preview page can start the same render and open the finished file.

`pnpm test` runs the schema, compile, and CLI tests, and `pnpm typecheck` covers the packages. The preview app typechecks separately with `pnpm exec tsc -p apps/preview/tsconfig.json --noEmit`.

## What has to be installed

| Tool | Used for |
| --- | --- |
| Node.js and pnpm | The CLI and the preview. |
| ffmpeg and ffprobe | Probe media, extract a 16 kHz wav, detect silence, crop face stills, and render. |
| `whisper-cli` | Word timings. Install it with `brew install whisper-cpp`. |
| A GGML model | The weights `whisper-cli` runs. They are not included with the binary. |
| Python 3 | Runs the SCRFD and MediaPipe face detector. The first `clip index` creates `vision/.venv` if needed. |
| Face models | Downloaded on the first face index into `vision/models`. They are not stored in git. The SCRFD weights are InsightFace models for non-commercial research use. |

ffmpeg can pull out the audio and find quiet stretches, but it cannot tell you where each word starts and ends. Captions and tighten need those timings, so `clip index` looks for `~/.clipshell/models/ggml-small.en.bin` or `ggml-base.en.bin`, or for whatever path you pass with `--model` or `CLIP_WHISPER_MODEL`. The English base model is about 141 MB. Playing a file you already have does not download or run it.

The first face index downloads `scrfd_10g_kps.onnx` and `face_landmarker.task` into `vision/models` if they are missing. Those files stay on this machine and are gitignored.

Burned-in karaoke goes through ffmpeg's libass filter, which the usual Homebrew ffmpeg build does not include. When that happens, `clip render` stops with `captions_unavailable` and leaves the script at `.clip/captions.ass`. The preview still draws those lines in the browser.

## Preview

`clip preview` prints a URL. The page shows the frame at the project aspect ratio, a transport row with the time, the frame size, play, and fullscreen, and a timeline you can zoom and pan. Fullscreen keeps play, pause, and a small scrub bar on the picture. Space plays and pauses. Left and right arrows step 100 ms, Shift steps a second, and comma and period step one frame. Command-Z undoes the last preview edit.

The line under the picture shows the playhead, the clip, and the selected word, face, or range. Copy for agent puts those times in milliseconds on the clipboard. Press S to split the clip under the playhead. Zooming the timeline only changes what you see. When the playhead walks off the visible strip, the timeline pans to keep it in view. Rearranging clips means editing `reel.yaml`.
