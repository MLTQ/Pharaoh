import React, { useRef, useEffect, useState } from "react";
import { Icon, StatusRing } from "../shared/atoms";
import type { MockProject, MockCastMember, MockScene } from "../../lib/types";
import { useProjectStore, deriveSlug } from "../../store/projectStore";
import { useJobStore } from "../../store/jobStore";
import { createScene, readScript, readRenderMeta } from "../../lib/tauriCommands";
import { rowsToPips, emptyPips, type ScenePips } from "../../lib/scenePips";
import { StoryShapeView } from "./StoryShapeView";
import { ProseScriptDialog } from "./ProseScriptDialog";
import { pyramidGeometry, actRows } from "../../lib/pyramidLayout";

interface PyramidViewProps {
  project: MockProject;
  scenes: MockScene[];
  cast: MockCastMember[];
  activeSceneNo: string;
  onOpenScene: (no: string) => void;
  onOpenBible: () => void;
}

interface NewSceneForm {
  title: string;
  description: string;
  location: string;
  act: string;
}

export const PyramidView: React.FC<PyramidViewProps> = ({
  project, scenes, cast, activeSceneNo, onOpenScene, onOpenBible,
}) => {
  const realProjectId = useProjectStore((s) => s.realProjectId);
  const addScene = useProjectStore((s) => s.addScene);
  const projectsDir = useProjectStore((s) => s.projectsDir);
  const updateScene = useProjectStore((s) => s.updateScene);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [manualScale, setManualScale] = useState<number | null>(null);
  // Pan offset in screen px. The canvas grows with the scene count (see
  // pyramidLayout), so the view drags and scrolls.
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const zoomRef = useRef(1);
  zoomRef.current = manualScale ?? scale;
  const [episodeDurationSec, setEpisodeDurationSec] = useState<number | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<NewSceneForm>({ title: "", description: "", location: "", act: "" });
  // The act label being renamed on the pyramid (its current name), if any.
  const [renamingAct, setRenamingAct] = useState<string | null>(null);
  const [actDraft, setActDraft] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [proseOpen, setProseOpen] = useState(false);
  // Tier II projection: scene plates, or the authored tension curve over the
  // same scenes. Same data, different view — not a separate document.
  const [tierMode, setTierMode] = useState<"plates" | "shape">("plates");

  // Per-scene asset pip counts, keyed by scene number (e.g. "S01"). Loads
  // once per project/scene-list change, then refreshes ONLY the affected
  // scene when a job completes instead of rescanning every scene in the project.
  const [pipsByScene, setPipsByScene] = useState<Record<string, ScenePips>>({});
  const scenesRef = useRef(scenes);
  scenesRef.current = scenes;
  const scenesKey = scenes.map((s) => `${s.no}:${s.slug ?? ""}`).join("|");
  const seenCompletedJobsRef = useRef<Set<string>>(new Set());
  const completedJobsKey = useJobStore((s) =>
    s.jobs
      .filter((j) => j.status === "complete")
      .map((j) => `${j.id}:${j.scene_slug ?? ""}`)
      .join("|"),
  );

  // Full load only when project or scene list changes.
  useEffect(() => {
    if (!realProjectId) { setPipsByScene({}); return; }
    let cancelled = false;
    // Record already-completed jobs so the incremental effect doesn't re-fetch them.
    seenCompletedJobsRef.current = new Set(
      useJobStore.getState().jobs.filter((j) => j.status === "complete").map((j) => j.id),
    );
    (async () => {
      const next: Record<string, ScenePips> = {};
      await Promise.all(scenesRef.current.map(async (s) => {
        const slug = s.slug ?? deriveSlug(s.no, s.title);
        try {
          const rows = await readScript({ projectId: realProjectId, sceneSlug: slug });
          next[s.no] = rowsToPips(rows);
        } catch {
          next[s.no] = emptyPips();
        }
      }));
      if (!cancelled) setPipsByScene(next);
    })();
    return () => { cancelled = true; };
  }, [realProjectId, scenesKey]);

  // Incremental refresh: only re-read scripts for scenes with newly completed jobs.
  useEffect(() => {
    if (!realProjectId || !completedJobsKey) return;
    const completed = useJobStore.getState().jobs.filter((j) => j.status === "complete");
    const affectedSlugs = new Set<string>();
    for (const j of completed) {
      if (!seenCompletedJobsRef.current.has(j.id)) {
        seenCompletedJobsRef.current.add(j.id);
        if (j.scene_slug) affectedSlugs.add(j.scene_slug);
      }
    }
    if (affectedSlugs.size === 0) return;

    const targetScenes = scenesRef.current.filter((s) =>
      affectedSlugs.has(s.slug ?? deriveSlug(s.no, s.title)),
    );
    if (targetScenes.length === 0) return;

    let cancelled = false;
    (async () => {
      const updates: Record<string, ScenePips> = {};
      await Promise.all(targetScenes.map(async (s) => {
        const slug = s.slug ?? deriveSlug(s.no, s.title);
        try {
          const rows = await readScript({ projectId: realProjectId, sceneSlug: slug });
          updates[s.no] = rowsToPips(rows);
        } catch {
          updates[s.no] = emptyPips();
        }
      }));
      if (!cancelled) setPipsByScene((prev) => ({ ...prev, ...updates }));
    })();
    return () => { cancelled = true; };
  }, [realProjectId, completedJobsKey]);

  const BASE_Y = 420;
  const PLATE_W = 184, PLATE_H = 188;
  const plateGap = 22;
  const n = scenes.length;
  // Scene plates stack in courses that widen downward once there are more
  // than a handful; the canvas and its outline grow to hold them. The story
  // shape projection keeps the one-row canvas.
  // Scenes with acts get a course per act; otherwise courses by count.
  const acts = tierMode === "plates" ? actRows(scenes.map((s) => s.act)) : null;
  const geo = pyramidGeometry(tierMode === "plates" ? n + 1 : 1, {
    plateW: PLATE_W, plateH: PLATE_H, gap: plateGap, rowGap: 64, baseY: BASE_Y, minW: 1280, bottom: 152,
  }, acts?.counts);
  const { W, H } = geo;

  useEffect(() => {
    const fit = () => {
      if (!wrapRef.current) return;
      const sx = wrapRef.current.clientWidth / W;
      const sy = wrapRef.current.clientHeight / H;
      setScale(Math.min(sx, sy, 1));
    };
    fit();
    const ro = new ResizeObserver(fit);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, [W, H]);

  // Trackpad / wheel: scroll pans; pinch (ctrl+wheel) or ⌘+wheel zooms
  // about the cursor. Native listener so the page itself never zooms.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const old = zoomRef.current;
        const next = Math.min(3, Math.max(0.1, old * Math.exp(-e.deltaY * 0.01)));
        const r = el.getBoundingClientRect();
        const cx = e.clientX - r.left - r.width / 2;
        const cy = e.clientY - r.top - r.height / 2;
        const k = next / old;
        setPan((p) => ({ x: cx - (cx - p.x) * k, y: cy - (cy - p.y) * k }));
        setManualScale(next);
      } else {
        setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onPanDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("input, textarea, select")) return;
    drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false };
  };
  const onPanMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return; // a click, not a drag
      d.moved = true;
      wrapRef.current?.setPointerCapture(e.pointerId);
    }
    setPan({ x: d.px + dx, y: d.py + dy });
  };
  const onPanUp = () => {
    if (drag.current?.moved) suppressClick.current = true;
    drag.current = null;
  };
  // Zoom buttons scale about the view centre, so the pan scales with them.
  const zoomBy = (k: number) => {
    const old = manualScale ?? scale;
    const next = Math.min(3, Math.max(0.1, old * k));
    setPan((p) => ({ x: p.x * (next / old), y: p.y * (next / old) }));
    setManualScale(next);
  };

  // Load episode duration from output/final.wav.meta.json when available.
  useEffect(() => {
    if (!realProjectId || !projectsDir) return;
    const metaPath = `${projectsDir}/${realProjectId}/output/final.wav`;
    readRenderMeta(metaPath)
      .then((m) => { if (m) setEpisodeDurationSec(m.duration_seconds); })
      .catch(() => {});
  }, [realProjectId, projectsDir, scenes.map((s) => s.status).join("|")]);

  const APEX_X = W / 2, APEX_Y = 60;
  const APEX_W = 340;
  const first = geo.rows[0];
  const last = geo.rows[geo.rows.length - 1];
  const lastBottom = last.top + PLATE_H;
  // Tier labels sit just left of the top course (the old fixed spots on a one-row canvas).
  const tierLabelX = Math.max(80, first.left - 380);
  // One course keeps the classic triangle; stacked courses get a silhouette
  // that hugs them: apex, each course's corners, then the base.
  const M = 24;
  const stacked = geo.rows.length > 1;
  // Never narrower than any course above (act rows needn't widen downward).
  const hull = geo.rows.map((r, i) => ({ top: r.top, left: Math.min(...geo.rows.slice(0, i + 1).map((q) => q.left)) }));
  const baseL = stacked ? Math.min(60, hull[hull.length - 1].left - M - 20) : 60;
  const outline = [
    `${APEX_X},40`,
    ...(stacked ? hull.map((r) => `${W - r.left + M},${r.top - 30}`) : []),
    `${W - baseL},${H - 40}`,
    `${baseL},${H - 40}`,
    ...(stacked ? [...hull].reverse().map((r) => `${r.left - M},${r.top - 30}`) : []),
  ].join(" ");

  const parseDurationSec = (s: string | undefined): number => {
    if (!s) return 0;
    const parts = s.split(":").map((p) => Number(p));
    if (parts.some((n) => !Number.isFinite(n))) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 1) return parts[0];
    return 0;
  };

  const episodeTotalSec = scenes.reduce((a, s) => a + parseDurationSec(s.duration), 0);

  const statusColors: Record<string, string> = {
    rendered: "oklch(0.72 0.13 145)",
    ready:    "oklch(0.72 0.10 230)",
    gen:      "oklch(0.78 0.14 75)",
    draft:    "oklch(0.45 0.01 145)",
  };

  const handleOpenForm = () => {
    // A new scene joins the last scene's act unless changed.
    setForm({ title: "", description: "", location: "", act: scenes[scenes.length - 1]?.act ?? "" });
    setFormError(null);
    setShowForm(true);
  };

  const handleCancelForm = () => {
    setShowForm(false);
    setFormError(null);
  };

  const handleCreate = async () => {
    if (!form.title.trim()) {
      setFormError("Title is required.");
      return;
    }
    if (!realProjectId) {
      setFormError("Open a project first.");
      return;
    }
    setFormBusy(true);
    setFormError(null);
    try {
      const scene = await createScene({
        projectId: realProjectId,
        title: form.title.trim(),
        description: form.description.trim() || undefined,
        location: form.location.trim() || undefined,
        act: form.act.trim() || undefined,
        index: scenes.length,
      });
      addScene(scene);
      setShowForm(false);
    } catch (e) {
      setFormError(String(e));
    } finally {
      setFormBusy(false);
    }
  };

  return (
    <div className="pyramid">
      {proseOpen && <ProseScriptDialog onClose={() => setProseOpen(false)} />}

      {/* Inline new-scene form (above pyramid canvas) */}
      {showForm && (
        <div style={{
          position: "absolute", top: 0, left: 0, right: 0, zIndex: 20,
          background: "var(--bg-2)",
          borderBottom: "1px solid var(--line-1)",
          padding: "16px 24px",
          display: "flex", flexDirection: "column", gap: 12,
        }}>
          <div style={{
            fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.18em",
            textTransform: "uppercase", color: "var(--fg-4)", marginBottom: 4,
          }}>
            New Scene
          </div>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ marginBottom: 0, flex: "1 1 200px" }}>
              <div className="field-label">
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--fg-3)" }}>
                  Title <span style={{ color: "var(--sfx)" }}>*</span>
                </span>
              </div>
              <input
                className="input"
                placeholder="Scene title"
                value={form.title}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                onKeyDown={(e) => { if (e.key === "Enter") handleCreate(); if (e.key === "Escape") handleCancelForm(); }}
                autoFocus
              />
            </div>
            <div className="field" style={{ marginBottom: 0, flex: "2 1 280px" }}>
              <div className="field-label">
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--fg-3)" }}>
                  Description
                </span>
              </div>
              <input
                className="input"
                placeholder="Brief scene description"
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                onKeyDown={(e) => { if (e.key === "Escape") handleCancelForm(); }}
              />
            </div>
            <div className="field" style={{ marginBottom: 0, flex: "1 1 160px" }}>
              <div className="field-label">
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--fg-3)" }}>
                  Location
                </span>
              </div>
              <input
                className="input"
                placeholder="INT. / EXT."
                value={form.location}
                onChange={(e) => setForm((f) => ({ ...f, location: e.target.value }))}
                onKeyDown={(e) => { if (e.key === "Escape") handleCancelForm(); }}
              />
            </div>
            <div className="field" style={{ marginBottom: 0, flex: "1 1 140px" }}>
              <div className="field-label">
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.12em", textTransform: "uppercase", color: "var(--fg-3)" }}>
                  Act
                </span>
              </div>
              <input
                className="input"
                placeholder="Act One (optional)"
                value={form.act}
                onChange={(e) => setForm((f) => ({ ...f, act: e.target.value }))}
                onKeyDown={(e) => { if (e.key === "Enter") handleCreate(); if (e.key === "Escape") handleCancelForm(); }}
              />
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", paddingBottom: 1 }}>
              <button className="btn" onClick={() => { setShowForm(false); setProseOpen(true); }} disabled={formBusy || !realProjectId} title="Make scenes from a prose chapter: narration, dialogue and sound cues">From prose…</button>
              <button className="btn" onClick={handleCancelForm} disabled={formBusy}>Cancel</button>
              <button className="btn btn-primary" onClick={handleCreate} disabled={formBusy}>
                {formBusy ? "Creating…" : "Create"}
              </button>
            </div>
          </div>
          {formError && (
            <div style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--sfx)" }}>
              {formError}
            </div>
          )}
        </div>
      )}

      <div
        ref={wrapRef}
        style={{ position: "absolute", inset: 0, overflow: "hidden", cursor: drag.current?.moved ? "grabbing" : "grab", touchAction: "none" }}
        onPointerDown={onPanDown}
        onPointerMove={onPanMove}
        onPointerUp={onPanUp}
        onPointerCancel={onPanUp}
        onClickCapture={(e) => {
          // The click that ends a drag must not open the plate under it.
          if (suppressClick.current) { suppressClick.current = false; e.stopPropagation(); e.preventDefault(); }
        }}
      >
        <div style={{
          width: W, height: H, position: "absolute",
          top: "50%", left: "50%",
          transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px)) scale(${manualScale ?? scale})`,
          transformOrigin: "center center",
        }}>
          {/* SVG silhouette + structure lines */}
          <svg
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
          >
            <polygon
              points={outline}
              fill="oklch(0.32 0.015 145 / 0.14)"
              stroke="oklch(0.5 0.02 145 / 0.35)"
              strokeWidth="1"
              strokeDasharray="2 4"
            />
            <line x1={APEX_X} y1="40" x2={first.left + 8} y2={BASE_Y - 4} stroke="oklch(0.5 0.02 145 / 0.3)" strokeWidth="0.8" strokeDasharray="2 3" />
            <line x1={APEX_X} y1="40" x2={first.right - 8} y2={BASE_Y - 4} stroke="oklch(0.5 0.02 145 / 0.3)" strokeWidth="0.8" strokeDasharray="2 3" />
            <line x1={APEX_X} y1="40" x2={APEX_X} y2={H - 40} stroke="oklch(0.5 0.02 145 / 0.18)" strokeWidth="0.8" strokeDasharray="1 4" />
            <line x1="120" y1={BASE_Y - 30} x2={W - 120} y2={BASE_Y - 30} stroke="oklch(0.5 0.02 145 / 0.25)" strokeWidth="0.8" strokeDasharray="2 3" />
            <line x1="60"  y1={lastBottom + 14} x2={W - 60} y2={lastBottom + 14} stroke="oklch(0.5 0.02 145 / 0.22)" strokeWidth="0.8" strokeDasharray="2 3" />
          </svg>

          {/* Title */}
          <div style={{ position: "absolute", top: 16, left: 24, zIndex: 5 }}>
            <div className="kicker" style={{ marginBottom: 2 }}>Project · Pyramid</div>
            <div style={{ fontSize: 16, fontWeight: 600, color: "var(--fg-0)" }}>{project.title}</div>
          </div>

          {/* Section labels */}
          <div style={{ position: "absolute", top: 30, left: APEX_X - 440, fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--fg-4)", background: "var(--bg-0)", padding: "0 8px" }}>Story Bible</div>
          <div style={{ position: "absolute", top: BASE_Y - 36, left: tierLabelX, fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--fg-4)", background: "var(--bg-0)", padding: "0 8px" }}>Scenes</div>

          {/* Tier II projection toggle */}
          <div style={{
            position: "absolute", top: BASE_Y - 41, left: tierLabelX + 100, zIndex: 6,
            display: "flex", background: "var(--bg-1)",
            border: "1px solid var(--line-1)", borderRadius: 2, overflow: "hidden",
          }}>
            {(["plates", "shape"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setTierMode(m)}
                title={m === "plates" ? "Scene plates" : "Story shape — drag scenes to set dramatic tension"}
                style={{
                  fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.14em",
                  textTransform: "uppercase", padding: "3px 10px", cursor: "pointer",
                  border: "none",
                  background: tierMode === m ? "color-mix(in oklch, var(--tts) 22%, transparent)" : "transparent",
                  color: tierMode === m ? "var(--fg-0)" : "var(--fg-4)",
                }}
              >
                {m}
              </button>
            ))}
          </div>
          <div style={{ position: "absolute", top: lastBottom + 6, left: 60, fontFamily: "var(--font-mono)", fontSize: 9, letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--fg-4)", background: "var(--bg-0)", padding: "0 8px" }}>Composition</div>

          {/* Apex card */}
          <div
            className={`apex`}
            onClick={onOpenBible}
            style={{ left: APEX_X - APEX_W / 2, top: APEX_Y, width: APEX_W, transform: "none", margin: 0 }}
          >
            <div className="apex-head">
              <span>Story Bible · {project.revision}</span>
              <span>{project.season}·{project.episode}</span>
            </div>
            <div className="apex-body">
              <div className="apex-title">{project.title}</div>
              <div className="apex-logline">"{project.logline}"</div>
              <div className="apex-meta">
                <div className="row"><span className="k">Runtime</span><span className="v">{episodeDurationSec != null ? `${Math.floor(episodeDurationSec / 60)}m ${Math.round(episodeDurationSec % 60)}s` : project.runtime}</span></div>
                <div className="row"><span className="k">Genre</span><span className="v">{project.genre}</span></div>
                <div className="row"><span className="k">Creator</span><span className="v">{project.creator}</span></div>
              </div>
            </div>
            <div className="apex-cast">
              <div className="apex-cast-title">Cast · {cast.length} voices</div>
              {cast.slice(0, 3).map((c) => (
                <div className="cast-row" key={c.id}>
                  <div className="av" style={{ background: `oklch(0.7 0.06 ${(c.id.charCodeAt(0) * 13) % 360})` }} />
                  <span className="name">{c.name}</span>
                  <span className="voice">{c.voice}</span>
                  <span className="scenes">{c.scenes} sc</span>
                </div>
              ))}
            </div>
          </div>

          {/* Act labels — click to rename the act for all its scenes */}
          {acts && geo.rows.map((row, r) => {
            const label = acts.labels[r];
            if (!label) return null;
            const commit = () => {
              const next = actDraft.trim();
              if (next && next !== label) {
                scenes.filter((sc) => (sc.act ?? "").trim() === label).forEach((sc) => updateScene(sc.no, { act: next }));
              }
              setRenamingAct(null);
            };
            return (
              <div key={`act-${r}`} style={{ position: "absolute", left: row.left, top: row.top - 22, zIndex: 6 }}>
                {renamingAct === label ? (
                  <input
                    autoFocus
                    className="input"
                    value={actDraft}
                    onChange={(e) => setActDraft(e.target.value)}
                    onBlur={commit}
                    onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") setRenamingAct(null); }}
                    onPointerDown={(e) => e.stopPropagation()}
                    style={{ height: 18, fontSize: 10, padding: "0 6px", width: 220 }}
                  />
                ) : (
                  <button
                    onClick={() => { setRenamingAct(label); setActDraft(label); }}
                    title="Rename this act"
                    style={{
                      fontFamily: "var(--font-mono)", fontSize: 9.5, letterSpacing: "0.18em", textTransform: "uppercase",
                      color: "var(--fg-2)", background: "var(--bg-1)", border: "none", padding: "1px 8px", cursor: "text",
                    }}
                  >
                    {label}
                  </button>
                )}
              </div>
            );
          })}

          {/* Scene plates */}
          {tierMode === "plates" && scenes.map((s, i) => {
            const { x, y: rowY } = geo.slots[i];
            // Derive pip ordering from real script rows (falls back to mock
            // nodes for demo mode, then to empty in real-project edge cases)
            const pips = pipsByScene[s.no];
            const realPipList: { kind: "tts" | "sfx" | "music"; placed: boolean }[] = [];
            if (pips) {
              (["tts", "sfx", "music"] as const).forEach((k) => {
                for (let p = 0; p < pips[k].placed; p++) realPipList.push({ kind: k, placed: true });
                for (let p = 0; p < pips[k].planned; p++) realPipList.push({ kind: k, placed: false });
              });
            } else {
              // Mock fallback (demo data) — treat all as placed
              (s.nodes ?? []).forEach((g) => {
                for (let p = 0; p < g.n; p++) realPipList.push({ kind: g.k, placed: true });
              });
            }
            const NODE_SIZE = 10, NODE_GAP = 4;
            const MAX_PIPS = Math.floor((PLATE_W - 24) / (NODE_SIZE + NODE_GAP));
            const visiblePips = realPipList.slice(0, MAX_PIPS);
            const overflow = realPipList.length - visiblePips.length;
            const totalNodes = visiblePips.length;
            const nodesW = totalNodes * NODE_SIZE + Math.max(0, totalNodes - 1) * NODE_GAP;
            const nodesStart = (PLATE_W - nodesW) / 2;

            return (
              <React.Fragment key={s.no}>
                <div
                  className={`plate ${activeSceneNo === s.no ? "active" : ""}`}
                  onClick={() => onOpenScene(s.no)}
                  style={{ position: "absolute", left: x, top: rowY, width: PLATE_W, margin: 0 }}
                >
                  <div className="plate-head">
                    <span className="plate-no">SCENE {s.no}</span>
                  </div>
                  <div className="plate-body">
                    <div className="plate-title">{s.title}</div>
                    <div className="plate-desc">{s.desc}</div>
                  </div>
                  <div className="plate-foot">
                    <div className="plate-status">
                      <StatusRing status={s.status} />
                      <span>{s.status}</span>
                    </div>
                    <span style={{ fontFamily: "var(--font-mono)", color: "var(--fg-3)" }}>{s.duration}</span>
                  </div>
                </div>

                {/* Connector + asset pips */}
                <svg style={{ position: "absolute", left: x, top: rowY + PLATE_H, width: PLATE_W, height: 36, pointerEvents: "none" }}>
                  <line x1={PLATE_W / 2} y1="0" x2={PLATE_W / 2} y2="14" stroke="oklch(0.5 0.025 145 / 0.5)" strokeWidth="1" strokeDasharray="2 2" />
                  {totalNodes > 0 && (
                    <line x1={nodesStart - 4} y1="14" x2={nodesStart + nodesW + 4} y2="14" stroke="oklch(0.5 0.025 145 / 0.4)" strokeWidth="1" />
                  )}
                </svg>
                {visiblePips.map((pip, idx) => {
                  const color = pip.kind === "tts" ? "var(--tts)" : pip.kind === "music" ? "var(--music)" : "var(--sfx)";
                  const cx = x + nodesStart + idx * (NODE_SIZE + NODE_GAP);
                  // Filled square for placed; hollow ring for planned-but-unplaced
                  const placed = pip.placed;
                  return (
                    <div
                      key={idx}
                      title={`${pip.kind.toUpperCase()} · ${placed ? "placed" : "planned"}`}
                      style={{
                        position: "absolute",
                        left: cx, top: rowY + PLATE_H + 18,
                        width: NODE_SIZE, height: NODE_SIZE,
                        borderRadius: pip.kind === "tts" ? "50%" : 2,
                        background: placed ? color : "transparent",
                        opacity: placed ? 0.92 : 0.65,
                        border: `1.5px solid color-mix(in oklch, ${color} ${placed ? 60 : 90}%, black)`,
                      }}
                    />
                  );
                })}
                {overflow > 0 && (
                  <div
                    title={`+${overflow} more`}
                    style={{
                      position: "absolute",
                      left: x + nodesStart + visiblePips.length * (NODE_SIZE + NODE_GAP),
                      top: rowY + PLATE_H + 17,
                      fontFamily: "var(--font-mono)", fontSize: 9,
                      color: "var(--fg-3)", letterSpacing: "0.04em",
                    }}
                  >
                    +{overflow}
                  </div>
                )}
              </React.Fragment>
            );
          })}

          {/* "+ Add scene" placeholder card */}
          {tierMode === "plates" && (() => {
            const { x: addCardX, y: addCardY } = geo.slots[n];
            return (
              <div
                onClick={handleOpenForm}
                title="Add scene"
                style={{
                  position: "absolute", left: addCardX, top: addCardY,
                  width: PLATE_W, height: PLATE_H,
                  border: "1.5px dashed var(--line-1)",
                  borderRadius: 4,
                  background: "color-mix(in oklch, var(--bg-2) 60%, transparent)",
                  display: "flex", flexDirection: "column",
                  alignItems: "center", justifyContent: "center", gap: 8,
                  cursor: "pointer",
                  opacity: 0.7,
                  transition: "opacity 0.15s",
                }}
                onMouseEnter={(e) => (e.currentTarget.style.opacity = "1")}
                onMouseLeave={(e) => (e.currentTarget.style.opacity = "0.7")}
              >
                <div style={{
                  width: 28, height: 28, borderRadius: "50%",
                  border: "1px dashed var(--line-1)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  color: "var(--fg-3)",
                }}>
                  <Icon name="plus" style={{ width: 14, height: 14 }} />
                </div>
                <span style={{
                  fontFamily: "var(--font-mono)", fontSize: 9,
                  letterSpacing: "0.14em", textTransform: "uppercase",
                  color: "var(--fg-4)",
                }}>
                  Add scene
                </span>
              </div>
            );
          })()}

          {/* Story shape — same scenes, projected as the authored tension curve */}
          {tierMode === "shape" && (
            n > 0 ? (
              <StoryShapeView
                scenes={scenes}
                activeSceneNo={activeSceneNo}
                left={60}
                top={BASE_Y - 14}
                width={W - 120}
                height={250}
                onSetTension={(sceneNo, tension) => updateScene(sceneNo, { tension })}
                onOpenScene={onOpenScene}
              />
            ) : (
              <div style={{
                position: "absolute", left: 60, top: BASE_Y - 14,
                width: W - 120, height: 250,
                display: "flex", alignItems: "center", justifyContent: "center",
                border: "1.5px dashed var(--line-1)", borderRadius: 4,
                fontFamily: "var(--font-mono)", fontSize: 10,
                letterSpacing: "0.14em", textTransform: "uppercase",
                color: "var(--fg-4)",
              }}>
                Add scenes to shape the story
              </div>
            )
          )}

          {/* Episode timeline bar */}
          <div style={{
            position: "absolute", left: 60, right: 60, bottom: 24,
            border: "1px solid var(--line-1)",
            background: "color-mix(in oklch, var(--bg-2) 80%, transparent)",
            borderRadius: 2, padding: "10px 16px",
            display: "flex", alignItems: "center", gap: 16,
            fontFamily: "var(--font-mono)", fontSize: 10, letterSpacing: "0.06em",
          }}>
            <span style={{ color: "var(--fg-3)", textTransform: "uppercase" }}>Episode timeline</span>
            <div style={{ flex: 1, height: 22 }}>
              <svg width="100%" height="22" viewBox="0 0 1000 22" preserveAspectRatio="none">
                {(() => {
                  let offset = 0;
                  return scenes.map((s) => {
                    const dur = parseDurationSec(s.duration);
                    const xx = episodeTotalSec > 0 ? (offset / episodeTotalSec) * 1000 : 0;
                    const w = episodeTotalSec > 0 ? (dur / episodeTotalSec) * 1000 : 0;
                    offset += dur;
                    return (
                      <g key={s.no}>
                        <rect x={xx + 1} y="4" width={w - 2} height="14" fill={statusColors[s.status] ?? statusColors.draft} opacity="0.6" rx="1" />
                        <text x={xx + 6} y="14" fill="oklch(0.95 0.01 95)" fontSize="9" fontFamily="var(--font-mono)" letterSpacing="0.06em">{s.no}</text>
                      </g>
                    );
                  });
                })()}
              </svg>
            </div>
            <span style={{ color: "var(--fg-1)" }}>{project.runtime}</span>
          </div>
        </div>
      </div>

      {/* Zoom readout */}
      <div className="pyramid-coord">
        <span>ZOOM {((manualScale ?? scale) * 100).toFixed(0)}%</span>
      </div>

      {/* Zoom controls */}
      <div className="pyramid-zoom">
        <button title="Zoom in (or pinch / ⌘-scroll)" onClick={() => zoomBy(1.25)}>
          <Icon name="plus" style={{ width: 14, height: 14 }} />
        </button>
        <button title="Zoom out" onClick={() => zoomBy(0.8)}>
          <Icon name="minus" style={{ width: 14, height: 14 }} />
        </button>
        <button title="Fit to window (drag or scroll to pan)" onClick={() => { setManualScale(null); setPan({ x: 0, y: 0 }); }}>
          <Icon name="fit" style={{ width: 14, height: 14 }} />
        </button>
      </div>
    </div>
  );
};
