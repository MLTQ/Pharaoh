import React, { useState } from "react";
import { useModelStore } from "../../store/modelStore";

const TTS_VARIANTS = [
  { id: "CustomVoice-1.7B", desc: "9 preset voices + instruction control" },
  { id: "VoiceDesign-1.7B", desc: "Free-form voice description" },
  { id: "Base-1.7B",        desc: "3-second voice cloning" },
  { id: "CustomVoice-0.6B", desc: "Preset voices, lightweight" },
  { id: "Base-0.6B",        desc: "Voice cloning, lightweight" },
];

const SFX_VARIANTS = [
  { id: "Woosh-DFlow", desc: "short foley, highest quality" },
  { id: "AudioLDM-M-Full", desc: "long effects and soundscapes, upstream default" },
  { id: "AudioLDM-S-Full-V2", desc: "smaller AudioLDM checkpoint" },
];

const SERVERS = [
  { kind: "tts"     as const, label: "Qwen3-TTS",          color: "var(--tts)",      port: 18001 },
  { kind: "sfx"     as const, label: "Woosh + AudioLDM",    color: "var(--sfx)",      port: 18002 },
  { kind: "music"   as const, label: "ACE-Step v1 (3.5B)",  color: "var(--music)",    port: 18003 },
  { kind: "dissect" as const, label: "Dissect",             color: "var(--st-ready)", port: 18007 },
];

type CardKind = (typeof SERVERS)[number]["kind"];

// The models behind one Load on the dissect server, keyed by the names
// its /health `loaded` list uses.
const DISSECT_MODELS = [
  { key: "separator", name: "BandIt Plus (DnR)",       role: "dialogue / music / effects separation" },
  { key: "diarizer",  name: "Nemotron-3-Diarization", role: "who speaks when · up to 8 per pass" },
  { key: "embedder",  name: "TitaNet-large",          role: "links voices across a long recording" },
  { key: "asr",       name: "Parakeet TDT 0.6B v3",   role: "transcripts with word timestamps" },
  { key: "tagger",    name: "AST (AudioSet)",         role: "labels sound effects, ambience and music" },
];

const STATUS_COLOR: Record<string, string> = {
  online:  "var(--st-rendered)",
  offline: "var(--sfx)",
  loading: "var(--st-gen)",
  unknown: "var(--fg-4)",
};

export const ModelsView: React.FC = () => {
  const { tts, sfx, music, dissect, health, loadProgress, loadModel, unloadModel, pollHealth } = useModelStore();
  const statusMap = { tts, sfx, music, dissect };
  const healthMap = { tts: health.tts, sfx: health.sfx, music: health.music, dissect: health.dissect };
  const progressMap = { tts: loadProgress.tts, sfx: loadProgress.sfx, music: loadProgress.music, dissect: loadProgress.dissect };

  const [ttsVariant, setTtsVariant] = useState("CustomVoice-1.7B");
  const [sfxVariant, setSfxVariant] = useState("Woosh-DFlow");
  const [busy, setBusy] = useState<Record<string, boolean>>({});

  const doLoad = async (kind: CardKind, variant?: string) => {
    setBusy((b) => ({ ...b, [kind]: true }));
    try { await loadModel(kind, variant); } finally {
      setBusy((b) => ({ ...b, [kind]: false }));
    }
  };

  const doUnload = async (kind: CardKind) => {
    setBusy((b) => ({ ...b, [kind]: true }));
    try { await unloadModel(kind); } finally {
      setBusy((b) => ({ ...b, [kind]: false }));
    }
  };

  return (
    <div className="panel-view" style={{ overflowY: "auto", gridTemplateColumns: "minmax(0, 1fr)" }}>
      <div style={{ maxWidth: 700, padding: "28px 32px" }}>
        <div style={{ marginBottom: 24, display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 22, fontWeight: 600, margin: 0, lineHeight: 1.2 }}>Models</h1>
            <div style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 6 }}>
              Load and unload inference models on demand.
            </div>
          </div>
          <button className="btn btn-sm" onClick={() => { pollHealth(); }} style={{ fontSize: 10.5 }}>
            Refresh status
          </button>
        </div>

        {SERVERS.map((s) => {
          const status = statusMap[s.kind];
          const h = healthMap[s.kind];
          const isBusy = !!busy[s.kind];
          const isLoaded = h?.model_loaded ?? false;
          const progress = progressMap[s.kind];
          const isBreeze = s.kind === "tts" && h?.engine === "breeze";
          const isMoss = s.kind === "sfx" && h?.engine === "moss";
          const isYue2 = s.kind === "music" && h?.engine === "yue2";

          const title = isBreeze
            ? "Breeze TTS 2"
            : s.kind === "tts"
            ? "Qwen3-TTS"
            : isMoss
            ? "MOSS-SoundEffect v2"
            : isYue2
            ? "YuE2 (3B)"
            : s.label;

          const statusSummary = status === "loading"
            ? "Loading weights…"
            : status === "online"
            ? isLoaded
              ? `Loaded${h?.model_variant ? ` · ${h.model_variant}` : ""}${h?.vram_mb ? ` · ${h.vram_mb} MB` : ""}`
              : "Standby"
            : status === "offline"
            ? "Offline"
            : "Checking…";

          const loadVariant = s.kind === "tts" && !isBreeze
            ? ttsVariant
            : s.kind === "sfx" && !isMoss
            ? sfxVariant
            : undefined;

          return (
            <div
              key={s.kind}
              style={{
                border: "1px solid var(--line-1)",
                background: "var(--bg-1)",
                borderRadius: "var(--radius)",
                marginBottom: 14,
                overflow: "hidden",
              }}
            >
              {/* Header */}
              <div style={{
                borderBottom: "1px solid var(--line-1)",
                padding: "12px 16px",
                display: "flex", alignItems: "center", gap: 10,
              }}>
                <span style={{
                  width: 8, height: 8, borderRadius: "50%",
                  background: STATUS_COLOR[status] ?? "var(--fg-4)",
                  flexShrink: 0,
                }} />
                <span style={{ fontWeight: 600, fontSize: 13 }}>{title}</span>
                <span style={{
                  fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--fg-4)", marginLeft: 2,
                }}>:{s.port}</span>
                <span style={{ flex: 1 }} />
                <span style={{
                  fontFamily: "var(--font-mono)", fontSize: 10,
                  color: status === "online" && !isLoaded ? "var(--fg-3)" : (STATUS_COLOR[status] ?? "var(--fg-4)"),
                }}>
                  {statusSummary}
                </span>
              </div>

              {/* Body */}
              <div style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Progress bar — visible while loading */}
                {status === "loading" && (
                  <div style={{ height: 3, background: "var(--bg-0)", borderRadius: 2, overflow: "hidden" }}>
                    <div style={{
                      height: "100%",
                      width: `${Math.max(4, Math.round(progress * 100))}%`,
                      background: s.color,
                      borderRadius: 2,
                      transition: "width 0.35s ease",
                    }} />
                  </div>
                )}

                {/* SFX variant picker — only for Woosh / AudioLDM */}
                {s.kind === "sfx" && !isMoss && (
                  <div>
                    <div className="field-label" style={{ marginBottom: 4 }}>Variant</div>
                    <select
                      className="select"
                      value={sfxVariant}
                      onChange={(e) => setSfxVariant(e.target.value)}
                      style={{ background: "var(--bg-0)", width: "100%", fontSize: 11 }}
                    >
                      {SFX_VARIANTS.map((v) => (
                        <option key={v.id} value={v.id}>{v.id} — {v.desc}</option>
                      ))}
                    </select>
                    {h?.audioldm_error && !h.audioldm_ready && (
                      <div style={{ color: "var(--fg-4)", fontSize: 10.5, marginTop: 5 }}>
                        AudioLDM optional dependencies are not installed.
                      </div>
                    )}
                  </div>
                )}

                {/* Dissect: five models behind one Load */}
                {s.kind === "dissect" && (
                  <div>
                    {DISSECT_MODELS.map((m) => {
                      const on = h?.loaded?.includes(m.key) ?? false;
                      const missing = m.key === "separator" && h && h.separator_ready === false;
                      return (
                        <div key={m.key} style={{ display: "flex", gap: 10, alignItems: "baseline", fontSize: 11.5, padding: "2px 0" }}>
                          <span style={{ width: 10, color: on ? "var(--st-rendered)" : "var(--fg-4)" }}>{on ? "●" : "○"}</span>
                          <span style={{ color: "var(--fg-1)", minWidth: 170 }}>{m.name}</span>
                          <span style={{ color: missing ? "var(--tts)" : "var(--fg-3)", fontSize: 10.5 }}>
                            {missing ? "weights missing — separation will be skipped" : m.role}
                          </span>
                        </div>
                      );
                    })}
                    {h?.stub && (
                      <div style={{ color: "var(--tts)", fontSize: 10.5, marginTop: 6 }}>
                        Stub mode{h.stub_reason ? ` — ${h.stub_reason}` : ""}. Imports produce placeholder speakers until Dissect is installed in Settings.
                      </div>
                    )}
                    <div style={{ color: "var(--fg-4)", fontSize: 10.5, marginTop: 6 }}>
                      Loads automatically on first import if skipped (~5.5 GB VRAM).
                    </div>
                  </div>
                )}

                {/* TTS variant picker — only for Qwen3-TTS */}
                {s.kind === "tts" && !isBreeze && (
                  <div>
                    <div className="field-label" style={{ marginBottom: 4 }}>Variant</div>
                    <select
                      className="select"
                      value={ttsVariant}
                      onChange={(e) => setTtsVariant(e.target.value)}
                      style={{ background: "var(--bg-0)", width: "100%", fontSize: 11 }}
                    >
                      {TTS_VARIANTS.map((v) => (
                        <option key={v.id} value={v.id}>{v.id} — {v.desc}</option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Actions */}
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <button
                    className="btn"
                    disabled={isBusy || status === "offline"}
                    onClick={() => doLoad(s.kind, loadVariant)}
                    style={{
                      borderColor: s.color, color: s.color,
                      background: `color-mix(in oklch, ${s.color} 10%, transparent)`,
                    }}
                  >
                    {isBusy ? "Loading…" : isLoaded ? "Reload" : "Load"}
                  </button>
                  {isLoaded && (
                    <button
                      className="btn"
                      disabled={isBusy}
                      onClick={() => doUnload(s.kind)}
                    >
                      Unload
                    </button>
                  )}
                  {status === "offline" && (
                    <span style={{ fontSize: 11, color: "var(--fg-4)" }}>
                      Server offline — check Settings to configure or start inference servers.
                    </span>
                  )}
                </div>
              </div>
            </div>
          );
        })}

      </div>
    </div>
  );
};
