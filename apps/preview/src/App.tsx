import { useEffect, useRef, useState } from "react";
import { Frame } from "./Frame.tsx";
import { Timeline } from "./Timeline.tsx";
import { clipAt, clock, type PreviewLine, type PreviewModel, type Selection, type Session } from "./types.ts";

export function App() {
  const [model, setModel] = useState<PreviewModel | null>(null);
  const [failed, setFailed] = useState("");
  const [session, setSession] = useState<Session>({ playheadMs: 0, selection: null });
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playingRef = useRef(false);
  const sessionRef = useRef(session);
  const saveTimer = useRef(0);
  const hydrated = useRef(false);
  sessionRef.current = session;
  playingRef.current = playing;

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
      }
    };
    void load(true).then(() => {
      hydrated.current = true;
    });
    const events = new EventSource("/api/events");
    events.addEventListener("project", () => {
      void load(false);
    });
    return () => {
      cancelled = true;
      events.close();
      window.clearTimeout(saveTimer.current);
    };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !model) return;
    const onTime = () => {
      if (!playingRef.current) return;
      const clip = clipAt(model.clips, sessionRef.current.playheadMs);
      if (!clip || sessionRef.current.playheadMs < clip.contentInMs) return;
      const timeline = clip.contentInMs + video.currentTime * 1000 - clip.srcInMs;
      if (timeline >= clip.timelineOutMs - 40) {
        const next = model.clips.find((item) => item.timelineInMs >= clip.timelineOutMs - 1);
        if (!next) {
          video.pause();
          setPlaying(false);
          commit({ ...sessionRef.current, playheadMs: model.durationMs }, true);
          return;
        }
        video.currentTime = next.srcInMs / 1000;
        commit({ ...sessionRef.current, playheadMs: next.contentInMs }, true);
        return;
      }
      commit({ ...sessionRef.current, playheadMs: Math.round(Math.max(clip.contentInMs, timeline)) }, false);
    };
    video.addEventListener("timeupdate", onTime);
    return () => video.removeEventListener("timeupdate", onTime);
  }, [model]);

  useEffect(() => {
    const video = videoRef.current;
    const clip = model ? clipAt(model.clips, session.playheadMs) : undefined;
    if (!video || !clip || playing || session.playheadMs < clip.contentInMs) return;
    const target = (clip.srcInMs + session.playheadMs - clip.contentInMs) / 1000;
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

  async function toggle() {
    const video = videoRef.current;
    if (!model) return;
    if (playing) {
      video?.pause();
      setPlaying(false);
      return;
    }
    const clip = clipAt(model.clips, session.playheadMs);
    if (video && clip && session.playheadMs >= clip.contentInMs) {
      video.currentTime = (clip.srcInMs + session.playheadMs - clip.contentInMs) / 1000;
      try {
        await video.play();
      } catch {
        setPlaying(false);
        return;
      }
    }
    setPlaying(true);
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

  return (
    <main className="shell">
      <header className="topbar">
        <div>
          <p className="mark">Clipshell</p>
          <h1>{model.file}</h1>
        </div>
        <p className="clock">
          {model.size[0]}×{model.size[1]}
          <span> {clock(playhead)} / {clock(model.durationMs)}</span>
        </p>
      </header>
      {model.issues.length > 0 ? (
        <p className="banner">{model.issues[0]?.message}</p>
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
              onClick={() => commit({ playheadMs: item.contentInMs, selection: { kind: "range", t0: item.contentInMs, t1: item.timelineOutMs, clipId: item.id } }, true)}
            >
              <strong>{item.id}</strong>
              <span>{clock(item.contentInMs)}–{clock(item.timelineOutMs)}</span>
            </button>
          ))}
        </section>
        <section className="stage-center">
          <Frame
            videoRef={videoRef}
            size={model.size}
            clip={clip}
            playheadMs={playhead}
            line={line}
            faces={model.faces}
            selectedFace={selection?.kind === "face" ? selection.face ?? null : null}
          />
          <button type="button" className="play" onClick={() => void toggle()} aria-pressed={playing}>
            {playing ? "Pause" : "Play"}
          </button>
        </section>
        <section className="rail" aria-label="Faces">
          <h2>Faces</h2>
          {model.faces.length === 0 ? <p className="hint">No face tracks yet. Run clip index, then choose who to blur.</p> : null}
          {model.faces.map((face) => (
            <button
              key={`${face.assetId}-${face.id}`}
              type="button"
              className={selection?.kind === "face" && selection.face === face.id ? "face on" : "face"}
              aria-pressed={selection?.kind === "face" && selection.face === face.id}
              onClick={() => commit({ playheadMs: playhead, selection: { kind: "face", face: face.id, assetId: face.assetId } }, true)}
            >
              {face.stillUrl ? <img src={face.stillUrl} alt="" /> : <span className="monogram">{face.id.slice(-2)}</span>}
              <span className="meta">
                <strong>{face.id}</strong>
                <span className={`pill ${face.role}`}>{face.following ? `${label(face.role)} · follow` : label(face.role)}</span>
              </span>
            </button>
          ))}
          <div className="selection">
            <h2>Selection</h2>
            <SelectionCopy selection={selection} />
            <p className="hint">Written to .clip/session.json. The project file stays as it is.</p>
          </div>
        </section>
      </div>
      <Timeline
        durationMs={model.durationMs}
        playheadMs={playhead}
        clips={model.clips}
        lines={model.lines}
        selection={selection}
        onSeek={(ms) => commit({ ...session, playheadMs: ms }, false)}
        onRange={(t0, t1, ms) => commit({ playheadMs: ms, selection: { kind: "range", t0, t1, clipId: clip?.id } }, false)}
        onWord={(lineId, word, t0, t1) => commit({ playheadMs: t0, selection: { kind: "word", lineId, word, t0, t1 } }, true)}
      />
    </main>
  );
}

function lineAt(lines: PreviewLine[], ms: number): PreviewLine | undefined {
  return lines.find((line) => ms >= line.t0 && ms < line.t1);
}

function label(role: "blur" | "keep" | "open"): string {
  if (role === "blur") return "blur";
  if (role === "keep") return "keep";
  return "unchosen";
}

function SelectionCopy(props: { selection: Selection | null }) {
  const selection = props.selection;
  if (!selection) return <p>Click a face, a word, or drag the timeline.</p>;
  if (selection.kind === "face") return <p>{selection.face} on {selection.assetId}</p>;
  if (selection.kind === "word") return <p>“{selection.word}” {clock(selection.t0 ?? 0)}–{clock(selection.t1 ?? 0)}</p>;
  return <p>{clock(selection.t0 ?? 0)}–{clock(selection.t1 ?? 0)}{selection.clipId ? ` · ${selection.clipId}` : ""}</p>;
}
