import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Frame, frameStyle } from "./Frame.tsx";
import { Timeline } from "./Timeline.tsx";
import { clipAt, clock, facePresence, selectionReadout, sourceSeconds, timelineFromSource, type CaptionStyle, type PreviewClip, type PreviewLine, type PreviewModel, type Session } from "./types.ts";

export function App() {
  const [model, setModel] = useState<PreviewModel | null>(null);
  const [failed, setFailed] = useState("");
  const [session, setSession] = useState<Session>({ playheadMs: 0, selection: null });
  const [playing, setPlaying] = useState(false);
  const [showBoxes, setShowBoxes] = useState(true);
  const [showBlur, setShowBlur] = useState(true);
  const [showSafe, setShowSafe] = useState(false);
  const [job, setJob] = useState<{ kind: string; state: string; message: string; output?: string }>({ kind: "", state: "idle", message: "" });
  const [renderProfile, setRenderProfile] = useState<"preview" | "final">("preview");
  const [copied, setCopied] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const bedRef = useRef<HTMLAudioElement>(null);
  const graph = useRef<{ ctx: AudioContext; videoGain: GainNode; bedGain: GainNode } | null>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const playingRef = useRef(false);
  const sessionRef = useRef(session);
  const saveTimer = useRef(0);
  const hydrated = useRef(false);
  const pendingSeek = useRef<{ target: number; until: number } | null>(null);
  const commitRef = useRef<(next: Session, immediate: boolean) => void>(() => {});
  const toggleRef = useRef<() => Promise<void>>(async () => {});
  const movePlayheadRef = useRef<(playheadMs: number, selection: Session["selection"], immediate: boolean) => void>(() => {});
  const splitRef = useRef<() => void>(() => {});
  const undoRef = useRef<() => void>(() => {});
  sessionRef.current = session;
  playingRef.current = playing;

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === playerRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      const typing = target instanceof HTMLElement && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === "z" || event.key === "Z")) {
        if (typing) return;
        event.preventDefault();
        undoRef.current();
        return;
      }
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (typing) return;
      const currentModel = model;
      if (!currentModel) return;
      if (event.code === "Space") {
        event.preventDefault();
        void toggleRef.current();
        return;
      }
      if (event.key === "s" || event.key === "S") {
        event.preventDefault();
        splitRef.current();
        return;
      }
      const frameMs = Math.max(1, Math.round(1000 / Math.max(currentModel.fps, 1)));
      const step = event.key === "," || event.key === "."
        ? frameMs
        : event.shiftKey ? 1000 : 100;
      if (event.key === "ArrowRight" || event.key === ".") {
        event.preventDefault();
        const next = Math.min(currentModel.durationMs, sessionRef.current.playheadMs + step);
        movePlayheadRef.current(next, sessionRef.current.selection ?? null, true);
        return;
      }
      if (event.key === "ArrowLeft" || event.key === ",") {
        event.preventDefault();
        const next = Math.max(0, sessionRef.current.playheadMs - step);
        movePlayheadRef.current(next, sessionRef.current.selection ?? null, true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [model]);

  useEffect(() => {
    let cancelled = false;
    const load = async (hydrate: boolean) => {
      const response = await fetch("/api/project");
      const body = (await response.json()) as PreviewModel & { message?: string };
      if (cancelled) return;
      if (!response.ok || !body.clips) {
        setFailed(body.message ?? "Could not read the reel.");
        return;
      }
      setFailed("");
      setModel(body);
      if (hydrate) {
        const saved = (await fetch("/api/session").then((item) => item.json())) as Session;
        if (!cancelled) setSession({ playheadMs: saved.playheadMs ?? 0, selection: saved.selection ?? null });
      } else {
        refreshWordSelection(body);
      }
    };
    void load(true).then(() => {
      hydrated.current = true;
    });
    const events = new EventSource("/api/events");
    events.addEventListener("project", () => {
      void load(false);
    });
    events.addEventListener("job", () => {
      void fetch("/api/job").then((item) => item.json()).then((body: { kind: string; state: string; message: string; output?: string }) => {
        if (!cancelled) setJob(body);
      });
    });
    void fetch("/api/job").then((item) => item.json()).then((body: { kind: string; state: string; message: string; output?: string }) => {
      if (!cancelled) setJob(body);
    });
    return () => {
      cancelled = true;
      events.close();
      window.clearTimeout(saveTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!playing || !model) return;
    let raf = 0;
    let lastNow = 0;
    let lastSave = 0;
    const tick = (now: number) => {
      const delta = lastNow ? now - lastNow : 0;
      lastNow = now;
      const video = videoRef.current;
      const current = sessionRef.current;
      const hold = pendingSeek.current;
      if (video && hold && Math.abs(video.currentTime - hold.target) > 0.12 && now < hold.until) {
        raf = requestAnimationFrame(tick);
        return;
      }
      pendingSeek.current = null;
      const clip = clipAt(model.clips, current.playheadMs);
      const sound = graph.current;
      if (video && clip && sound) {
        video.playbackRate = clip.speed || 1;
        sound.videoGain.gain.value = clip.gain;
      }
      syncBed(model.audio, current.playheadMs, playingRef.current);
      if (!video || !clip) {
        setPlaying(false);
        commitRef.current({ ...current, playheadMs: model.durationMs }, true);
        return;
      }
      let nextMs = current.playheadMs;
      if (current.playheadMs < clip.contentInMs) {
        nextMs = Math.min(clip.contentInMs, Math.round(current.playheadMs + delta));
        if (nextMs >= clip.contentInMs) {
          video.currentTime = sourceSeconds(clip, nextMs);
          void video.play().catch(() => setPlaying(false));
        }
      } else if (!video.paused) {
        const timeline = timelineFromSource(clip, video.currentTime);
        if (timeline >= clip.timelineOutMs - 40) {
          const next = model.clips.find((item) => item.timelineInMs >= clip.timelineOutMs - 1);
          if (!next) {
            video.pause();
            setPlaying(false);
            commitRef.current({ ...current, playheadMs: model.durationMs }, true);
            return;
          }
          if (next.contentInMs <= clip.timelineOutMs + 1) {
            video.currentTime = sourceSeconds(next, next.contentInMs);
            nextMs = next.contentInMs;
          } else {
            video.pause();
            nextMs = clip.timelineOutMs;
          }
        } else {
          nextMs = Math.round(Math.max(clip.contentInMs, Math.min(clip.timelineOutMs, timeline)));
        }
      }
      if (nextMs !== current.playheadMs) {
        const next = { ...current, playheadMs: nextMs };
        if (now - lastSave > 200) {
          lastSave = now;
          commitRef.current(next, true);
        } else {
          setSession(next);
          sessionRef.current = next;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, model]);

  useEffect(() => {
    const video = videoRef.current;
    const clip = model ? clipAt(model.clips, session.playheadMs) : undefined;
    if (!video || !clip || playing || session.playheadMs < clip.contentInMs) return;
    const target = sourceSeconds(clip, session.playheadMs);
    if (Number.isFinite(target) && Math.abs(video.currentTime - target) > 0.08) video.currentTime = target;
  }, [session.playheadMs, playing, model]);

  function commit(next: Session, immediate: boolean) {
    setSession(next);
    sessionRef.current = next;
    if (!hydrated.current) return;
    window.clearTimeout(saveTimer.current);
    const send = () => {
      void fetch("/api/session", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
    };
    if (immediate) send();
    else saveTimer.current = window.setTimeout(send, 150);
  }
  commitRef.current = commit;
  movePlayheadRef.current = movePlayhead;

  function movePlayhead(playheadMs: number, selection: Session["selection"], immediate: boolean) {
    commit({ playheadMs, selection }, immediate);
    const video = videoRef.current;
    const currentModel = model;
    if (!video || !currentModel || !playingRef.current) return;
    const clip = clipAt(currentModel.clips, playheadMs);
    if (!clip || playheadMs < clip.contentInMs) return;
    const target = sourceSeconds(clip, playheadMs);
    pendingSeek.current = { target, until: performance.now() + 400 };
    video.currentTime = target;
  }

  async function toggle() {
    const video = videoRef.current;
    if (!model) return;
    if (playing) {
      video?.pause();
      bedRef.current?.pause();
      setPlaying(false);
      commit(sessionRef.current, true);
      return;
    }
    const atEnd = session.playheadMs >= model.durationMs - 40;
    const playheadMs = atEnd ? 0 : session.playheadMs;
    if (atEnd) commit({ ...session, playheadMs: 0 }, true);
    const clip = clipAt(model.clips, playheadMs);
    if (video && clip && playheadMs >= clip.contentInMs) {
      const target = sourceSeconds(clip, playheadMs);
      video.playbackRate = clip.speed || 1;
      const sound = ensureGraph();
      if (sound) {
        sound.videoGain.gain.value = clip.gain;
        void sound.ctx.resume();
      }
      const needsSeek = Math.abs(video.currentTime - target) > 0.05;
      // play() has to start in the click. Awaiting the seek first drops the
      // user gesture, and the browser then refuses playback with sound.
      syncBed(model.audio ?? [], playheadMs, true);
      const started = video.play();
      if (needsSeek) video.currentTime = target;
      try {
        await started;
      } catch {
        setPlaying(false);
        return;
      }
    }
    setPlaying(true);
  }
  toggleRef.current = toggle;

  function ensureGraph(): { ctx: AudioContext; videoGain: GainNode; bedGain: GainNode } | null {
    if (graph.current) return graph.current;
    const video = videoRef.current;
    if (!video) return null;
    const ctx = new AudioContext();
    const videoGain = ctx.createGain();
    ctx.createMediaElementSource(video).connect(videoGain).connect(ctx.destination);
    const bedGain = ctx.createGain();
    const bed = bedRef.current;
    if (bed) ctx.createMediaElementSource(bed).connect(bedGain).connect(ctx.destination);
    graph.current = { ctx, videoGain, bedGain };
    return graph.current;
  }

  function syncBed(audio: PreviewClip[], playheadMs: number, active: boolean) {
    const bed = bedRef.current;
    const sound = graph.current;
    if (!bed) return;
    const clip = audio.find((item) => playheadMs >= item.contentInMs && playheadMs < item.timelineOutMs);
    if (!active || !clip) {
      if (!bed.paused) bed.pause();
      return;
    }
    if (bed.dataset.clip !== clip.id || bed.src !== new URL(clip.mediaUrl, window.location.href).href) {
      bed.src = clip.mediaUrl;
      bed.dataset.clip = clip.id;
    }
    bed.playbackRate = clip.speed || 1;
    if (sound) sound.bedGain.gain.value = clip.gain;
    const target = sourceSeconds(clip, playheadMs);
    if (Math.abs(bed.currentTime - target) > 0.25) bed.currentTime = target;
    if (bed.paused) void bed.play().catch(() => {});
  }

  function splitAtPlayhead() {
    const currentModel = model;
    if (!currentModel) return;
    const current = clipAt(currentModel.clips, sessionRef.current.playheadMs);
    if (!current) return;
    void fetch("/api/split", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: current.id, playheadMs: sessionRef.current.playheadMs }),
    }).then((response) => {
      if (!response.ok) return;
      return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }
  splitRef.current = splitAtPlayhead;

  function undoEdit() {
    void fetch("/api/undo", { method: "POST" }).then((response) => {
      if (!response.ok) return;
      return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
    }).then((body) => {
      if (body?.clips) {
        setModel(body);
        refreshWordSelection(body);
      }
    }).catch(() => {});
  }
  undoRef.current = undoEdit;

  function refreshWordSelection(next: PreviewModel) {
    const current = sessionRef.current;
    const selection = current.selection;
    if (selection?.kind !== "word" || selection.t0 == null || selection.word?.includes(" ")) return;
    const match = next.lines.flatMap((line) => line.words.map((word) => ({ lineId: line.id, word }))).find((item) => item.word.t0 === selection.t0);
    if (!match) {
      commit({ ...current, selection: null }, true);
      return;
    }
    if (match.word.w === selection.word && match.lineId === selection.lineId) return;
    commit({ ...current, selection: { ...selection, lineId: match.lineId, word: match.word.w, t1: match.word.t1 } }, true);
  }

  function saveClip(patch: { id: string; srcInMs?: number; srcOutMs?: number; gapBeforeMs?: number; gain?: number; speed?: number }) {
    setModel((current) => {
      if (!current) return current;
      const apply = (clip: PreviewClip) => clip.id === patch.id ? { ...clip, ...patch } : clip;
      return { ...current, clips: current.clips.map(apply), audio: current.audio.map(apply) };
    });
    void fetch("/api/clip", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).then((response) => {
      if (!response.ok) return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
      return null;
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }

  function saveFaceRole(face: string, role: "blur" | "keep") {
    saveFaceRoles([face], role);
  }

  function saveFaceRoles(faces: string[], role: "blur" | "keep") {
    const chosen = new Set(faces);
    setModel((current) => current ? {
      ...current,
      faces: current.faces.map((item) => chosen.has(item.id) ? { ...item, role } : item),
    } : current);
    void fetch("/api/face-roles", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ faces, role }),
    }).then((response) => {
      if (!response.ok) return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
      return null;
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }

  async function runRender() {
    setJob({ kind: "render", state: "running", message: renderProfile === "final" ? "Rendering the full-size file…" : "Rendering a preview file…" });
    const response = await fetch("/api/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profile: renderProfile }),
    });
    const body = (await response.json()) as { ok?: boolean; message?: string; output?: string };
    if (!response.ok) setJob({ kind: "render", state: "error", message: body.message ?? "Render failed." });
    else setJob({ kind: "", state: "idle", message: "", output: body.output });
  }

  async function runIndex() {
    setJob({ kind: "index", state: "running", message: "Indexing words and faces…" });
    const response = await fetch("/api/index", { method: "POST" });
    const body = (await response.json()) as { ok?: boolean; message?: string };
    if (!response.ok) setJob({ kind: "index", state: "error", message: body.message ?? "Indexing failed." });
    else setJob({ kind: "", state: "idle", message: "" });
    const project = await fetch("/api/project").then((item) => item.json()) as PreviewModel;
    if (project.clips) setModel(project);
  }

  function saveBlurStrength(strength: number) {
    setModel((current) => (current ? { ...current, blurStrength: strength } : current));
    void fetch("/api/blur-strength", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ strength }),
    }).then((response) => {
      if (!response.ok) return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
      return null;
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }

  function saveCaptionWord(lineId: string, t0: number, word: string) {
    const text = word.trim();
    if (!text) return;
    setModel((current) => current ? {
      ...current,
      lines: current.lines.map((line) => line.id === lineId
        ? { ...line, words: line.words.map((item) => item.t0 === t0 ? { ...item, w: text } : item) }
        : line),
    } : current);
    const current = sessionRef.current;
    if (current.selection?.kind === "word" && current.selection.t0 === t0) {
      commit({ ...current, selection: { ...current.selection, lineId, word: text } }, true);
    }
    void fetch("/api/caption-word", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lineId, t0, w: text }),
    }).then((response) => {
      if (!response.ok) return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
      return null;
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }

  function saveCaption(style: CaptionStyle) {
    setModel((current) => (current ? { ...current, caption: style } : current));
    void fetch("/api/caption-style", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(style),
    }).then((response) => {
      if (!response.ok) return fetch("/api/project").then((again) => again.json() as Promise<PreviewModel>);
      return null;
    }).then((body) => {
      if (body?.clips) setModel(body);
    }).catch(() => {});
  }

  function toggleFullscreen() {
    const player = playerRef.current;
    if (!player) return;
    if (document.fullscreenElement === player) void document.exitFullscreen();
    else void player.requestFullscreen();
  }

  if (failed) {
    return <main className="shell"><p className="empty">{failed}</p></main>;
  }
  if (!model) {
    return <main className="shell"><p className="empty">Opening the project…</p></main>;
  }

  const playhead = Math.min(session.playheadMs, model.durationMs);
  const clip = clipAt(model.clips, playhead);
  const line = lineAt(model.lines, playhead);
  const selection = session.selection ?? null;
  const faces = model.faces;
  const hasCaptions = model.lines.some((item) => item.words.length > 0);
  const captionEdit = selection?.kind === "word" && selection.t0 != null
    ? model.lines.flatMap((item) => item.words.map((word) => ({ lineId: item.id, word }))).find((item) => item.word.t0 === selection.t0 && item.word.w === selection.word)
    : undefined;
  const readout = selectionReadout(playhead, clip?.id, selection);

  return (
    <main className="shell">
      <header className="topbar">
        <img className="logo" src="/logo.svg" alt="" width={22} height={22} />
        <p className="mark">Clipshell</p>
        <h1>{model.file}</h1>
        <span className="transport-gap" />
        <label className="render-profile">
          Export
          <select value={renderProfile} onChange={(event) => setRenderProfile(event.target.value === "final" ? "final" : "preview")}>
            <option value="preview">Preview size</option>
            <option value="final">Full size</option>
          </select>
        </label>
        <button type="button" className="chip" onClick={() => undoEdit()}>Undo</button>
        <button type="button" className="chip" onClick={() => splitAtPlayhead()}>Split</button>
        <button type="button" className="chip" disabled={job.state === "running"} onClick={() => void runRender()}>Render</button>
        {job.output ? <a className="chip" href={`/${job.output}`}>Open {job.output}</a> : null}
      </header>
      {job.state === "running" ? <p className="banner">{job.message || "Working…"}</p> : null}
      {job.state === "error" ? <p className="banner">{job.message}</p> : null}
      {model.issues.length > 0 ? (
        <div className="banner issues">
          {model.issues.map((issue) => (
            <p key={`${issue.code}-${issue.message}`}>{issue.message}{nextStep(issue.code)}</p>
          ))}
          {model.issues.some((issue) => issue.code === "word_index_missing" || issue.code === "face_index_missing") ? (
            <button type="button" className="chip" disabled={job.state === "running"} onClick={() => void runIndex()}>Index now</button>
          ) : null}
        </div>
      ) : null}
      <div className="stage">
        <section className="rail" aria-label="Clips">
          <h2>Clips</h2>
          {model.clips.length === 0 ? <p className="hint">No clips in this project.</p> : null}
          {model.clips.map((item) => (
            <button
              key={item.id}
              type="button"
              className={clip?.id === item.id ? "row on" : "row"}
              onClick={() => movePlayhead(item.contentInMs, { kind: "range", t0: item.contentInMs, t1: item.timelineOutMs, clipId: item.id }, true)}
            >
              <strong>{item.id}</strong>
              <span>{clock(item.contentInMs)}–{clock(item.timelineOutMs)}</span>
            </button>
          ))}
          <h2>Faces</h2>
          {faces.length === 0 ? <p className="hint">No faces indexed yet.</p> : null}
          {faces.length > 0 ? (
            <div className="face-bulk">
              <button type="button" className="chip" onClick={() => saveFaceRoles(faces.filter((face) => face.role === "open").map((face) => face.id), "blur")}>Blur unnamed</button>
              <button type="button" className="chip" onClick={() => saveFaceRoles(faces.map((face) => face.id), "blur")}>Blur all</button>
              <button type="button" className="chip" onClick={() => saveFaceRoles(faces.map((face) => face.id), "keep")}>Keep all</button>
            </div>
          ) : null}
          {faces.map((face) => {
            const presence = facePresence(face, model.clips, model.durationMs);
            const selected = selection?.kind === "face" && selection.face === face.id;
            return (
              <div key={`${face.assetId}-${face.id}`} className={selected ? "face on" : "face"}>
                <button
                  type="button"
                  className="face-jump"
                  onClick={() => {
                    const t0 = presence?.t0 ?? playhead;
                    movePlayhead(t0, { kind: "face", face: face.id, assetId: face.assetId, t0, t1: presence?.t1 ?? t0 }, true);
                  }}
                >
                  {face.stillUrl ? <img src={face.stillUrl} alt="" /> : <span className="monogram">{face.id.replace(/^face:/, "")}</span>}
                  <span className="meta">
                    <strong>{face.id}</strong>
                    <span className={`pill ${face.role}`}>{face.role === "open" ? "unnamed" : face.role}</span>
                    <span>{presence ? `${clock(presence.t0)} · ${clock(presence.durationMs)}` : "off this cut"}</span>
                  </span>
                </button>
                <span className="face-actions">
                  <button type="button" aria-pressed={face.role === "blur"} onClick={() => saveFaceRole(face.id, "blur")}>Blur</button>
                  <button type="button" aria-pressed={face.role === "keep"} onClick={() => saveFaceRole(face.id, "keep")}>Keep</button>
                </span>
              </div>
            );
          })}
        </section>
        <section className="stage-center">
          <div className="player" ref={playerRef} style={frameStyle(model.size)}>
            <audio ref={bedRef} preload="auto" />
            <Frame
              videoRef={videoRef}
              clip={clip}
              playheadMs={playhead}
              line={line}
              faces={faces}
              selectedFace={selection?.kind === "face" ? selection.face ?? null : null}
              size={model.size}
              blurStrength={model.blurStrength}
              showBoxes={showBoxes && !playing}
              showBlur={showBlur}
              showSafe={showSafe}
              caption={model.caption}
              captionFonts={model.captionFonts}
              onCaption={saveCaption}
              onSelectFace={(face) => {
                const match = model.faces.find((item) => item.id === face);
                commit({ playheadMs: playhead, selection: { kind: "face", face, assetId: match?.assetId, t0: playhead, t1: playhead } }, true);
              }}
              onFaceRole={saveFaceRole}
            />
            <div className="transport">
              {fullscreen ? (
                <Scrub
                  durationMs={model.durationMs}
                  playheadMs={playhead}
                  onSeek={(ms) => movePlayhead(ms, session.selection ?? null, false)}
                />
              ) : null}
              <div className="transport-row">
                <p className="clock">{clock(playhead)}<span> / {clock(model.durationMs)}</span></p>
                <p className="size">{model.size[0]}×{model.size[1]}</p>
                <span className="transport-gap" />
                <button type="button" className="icon" onClick={() => void toggle()} aria-pressed={playing} aria-label={playing ? "Pause" : "Play"}>
                  {playing ? <PauseIcon /> : <PlayIcon />}
                </button>
                <button type="button" className="icon quiet" onClick={toggleFullscreen} aria-pressed={fullscreen} aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
                  {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
      {captionEdit && selection?.t0 != null ? (
        <CaptionWordEdit
          lineId={captionEdit.lineId}
          t0={selection.t0}
          word={captionEdit.word.w}
          onSave={(word) => saveCaptionWord(captionEdit.lineId, selection.t0!, word)}
        />
      ) : null}
      <div className="selection-readout">
        <p>{readout.label}</p>
        <button
          type="button"
          className="chip"
          onClick={() => {
            void navigator.clipboard.writeText(readout.handoff).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            }).catch(() => {});
          }}
        >
          {copied ? "Copied" : "Copy for agent"}
        </button>
      </div>
      <div className="overlay-tools">
        <button type="button" className={showBoxes ? "chip on" : "chip"} aria-pressed={showBoxes} onClick={() => setShowBoxes((value) => !value)}>Boxes</button>
        <button type="button" className={showBlur ? "chip on" : "chip"} aria-pressed={showBlur} onClick={() => setShowBlur((value) => !value)}>Blur</button>
        <button type="button" className={showSafe ? "chip on" : "chip"} aria-pressed={showSafe} onClick={() => setShowSafe((value) => !value)}>Safe zones</button>
        <label className="blur-size">
          Blur size
          <input
            type="range"
            min={1}
            max={96}
            step={1}
            value={model.blurStrength}
            aria-label="Blur size"
            onChange={(event) => saveBlurStrength(Number(event.target.value))}
          />
          <span>{model.blurStrength}</span>
        </label>
      </div>
      <Timeline
        durationMs={model.durationMs}
        playheadMs={playhead}
        clips={model.clips}
        lines={hasCaptions ? model.lines : []}
        faces={faces}
        audio={model.audio ?? []}
        selection={selection}
        onClip={saveClip}
        onSeek={(ms) => movePlayhead(ms, session.selection ?? null, false)}
        onRange={(t0, t1, ms, clipId) => movePlayhead(ms, { kind: "range", t0, t1, clipId: clipId ?? clip?.id }, false)}
        onWord={(lineId, word, t0, t1) => movePlayhead(t0, { kind: "word", lineId, word, t0, t1 }, true)}
        onFace={(face, t0, t1) => movePlayhead(t0, { kind: "face", face: face.id, assetId: face.assetId, t0, t1 }, true)}
      />
    </main>
  );
}

function CaptionWordEdit(props: { lineId: string; t0: number; word: string; onSave: (word: string) => void }) {
  const [draft, setDraft] = useState(props.word);
  useEffect(() => {
    setDraft(props.word);
  }, [props.lineId, props.t0, props.word]);
  return (
    <form
      className="caption-edit"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSave(draft);
      }}
    >
      <label>
        Caption word
        <input value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="Caption word" />
      </label>
      <button type="submit" className="chip">Save word</button>
    </form>
  );
}

function lineAt(lines: PreviewLine[], ms: number): PreviewLine | undefined {
  return lines.find((line) => ms >= line.t0 && ms < line.t1);
}

function nextStep(code: string): string {
  if (code === "word_index_missing" || code === "face_index_missing") return " Use Index now, or run clip index.";
  if (code === "face_unhandled") return " Choose Blur or Keep on that face.";
  if (code === "asset_missing") return " Put the media file in the project.";
  return "";
}

function Scrub(props: { durationMs: number; playheadMs: number; onSeek: (ms: number) => void }) {
  function seek(event: ReactPointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const ratio = bounds.width === 0 ? 0 : (event.clientX - bounds.left) / bounds.width;
    props.onSeek(Math.round(Math.min(1, Math.max(0, ratio)) * props.durationMs));
  }

  const ratio = props.durationMs === 0 ? 0 : props.playheadMs / props.durationMs;
  return (
    <div
      className="scrub"
      role="slider"
      aria-label="Timeline"
      aria-valuemin={0}
      aria-valuemax={props.durationMs}
      aria-valuenow={Math.round(props.playheadMs)}
      aria-valuetext={clock(props.playheadMs)}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        seek(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) seek(event);
      }}
    >
      <div className="scrub-bar" />
      <div className="scrub-fill" style={{ width: `${ratio * 100}%` }} />
    </div>
  );
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 5.5v13l11-6.5-11-6.5z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 5h4.5v14H6V5zm7.5 0H18v14h-4.5V5z" fill="currentColor" />
    </svg>
  );
}

function FullscreenIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9V4h5v2H6v3H4zm10-5h5v5h-2V6h-3V4zM4 15h2v3h3v2H4v-5zm14 3v-3h2v5h-5v-2h3z" fill="currentColor" />
    </svg>
  );
}

function ExitFullscreenIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" fill="currentColor" />
    </svg>
  );
}
