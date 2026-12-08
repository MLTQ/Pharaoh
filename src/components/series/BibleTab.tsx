import React from "react";
import type { Series } from "../../lib/types";
import { Field, SectionTitle, TwoCol, monoMeta } from "./seriesUi";

export const BibleTab: React.FC<{ series: Series; patch: (p: Partial<Series>) => void }> = ({ series, patch }) => {
  const setBeat = (i: number, p: Partial<Series["formula"][number]>) =>
    patch({ formula: series.formula.map((b, j) => (j === i ? { ...b, ...p } : b)) });
  const move = (i: number, d: -1 | 1) => {
    const f = [...series.formula];
    const j = i + d;
    if (j < 0 || j >= f.length) return;
    [f[i], f[j]] = [f[j], f[i]];
    patch({ formula: f });
  };

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Field label="Title">
        <input className="input" value={series.title} onChange={(e) => patch({ title: e.target.value })} />
      </Field>
      <Field label="Logline">
        <input className="input" value={series.logline} onChange={(e) => patch({ logline: e.target.value })} />
      </Field>
      <Field label="Premise">
        <textarea className="textarea" value={series.premise} onChange={(e) => patch({ premise: e.target.value })} />
      </Field>
      <TwoCol>
        <Field label="Tone">
          <input className="input" value={series.tone} onChange={(e) => patch({ tone: e.target.value })} />
        </Field>
        <Field label="Themes" hint="Comma separated.">
          <input
            className="input" value={series.themes.join(", ")}
            onChange={(e) => patch({ themes: e.target.value.split(",") })}
          />
        </Field>
      </TwoCol>
      <Field label="World">
        <textarea className="textarea" style={{ minHeight: 160 }} value={series.world}
          onChange={(e) => patch({ world: e.target.value })} />
      </Field>
      <TwoCol>
        <Field label="Continuity">
          <div style={{ display: "flex", gap: 8 }}>
            {([["episodic", "Episodic", "Status quo resets each episode"], ["serialized", "Serialized", "Events carry forward"]] as const).map(([id, label, title]) => (
              <button
                key={id} title={title} className="btn"
                onClick={() => patch({ continuity: id })}
                style={series.continuity === id ? { borderColor: "var(--fg-1)", color: "var(--fg-0)", background: "var(--bg-3)" } : undefined}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Episode length (minutes)">
          <input
            className="input" type="number" min={1} max={120} value={series.episode_minutes || ""}
            onChange={(e) => patch({ episode_minutes: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
          />
        </Field>
      </TwoCol>

      <div>
        <SectionTitle right={
          <button className="btn btn-sm" onClick={() => patch({ formula: [...series.formula, { name: "", description: "" }] })}>+ Beat</button>
        }>
          Formula
        </SectionTitle>
        {series.formula.length === 0 ? (
          <div style={{ fontSize: 11.5, color: "var(--fg-4)" }}>No beats.</div>
        ) : (
          <div style={{ display: "grid", gap: 6 }}>
            {series.formula.map((b, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "28px 180px minmax(0, 1fr) auto", gap: 8, alignItems: "center" }}>
                <span style={{ ...monoMeta, color: "var(--fg-2)" }}>{i + 1}</span>
                <input className="input" value={b.name} placeholder="Beat" onChange={(e) => setBeat(i, { name: e.target.value })} />
                <input className="input" value={b.description} placeholder="Description" onChange={(e) => setBeat(i, { description: e.target.value })} />
                <span style={{ display: "flex", gap: 2 }}>
                  <button className="btn btn-sm" onClick={() => move(i, -1)} title="Move up">↑</button>
                  <button className="btn btn-sm" onClick={() => move(i, 1)} title="Move down">↓</button>
                  <button className="btn btn-sm" onClick={() => patch({ formula: series.formula.filter((_, j) => j !== i) })} title="Remove">×</button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
