import React from "react";
import { EmptyState } from "./atoms";
import type { AgentLogEntry } from "../../lib/types";

interface AgentFeedProps {
  log: AgentLogEntry[];
}

export const AgentFeed: React.FC<AgentFeedProps> = ({ log }) => (
  <div className="agent-feed">
    <div className="asset-group-head">
      <span>AGENT ACTIVITY</span>
      {log.length > 0 && <span style={{ color: "var(--fg-3)" }}>{log.length}</span>}
    </div>
    {log.length === 0 ? (
      <EmptyState
        title="No activity yet"
        body="Agent actions and suggestions will appear here."
        compact
      />
    ) : (
      log.map((m, i) => (
        <div key={i} className="agent-msg">
          <div className="who">
            <span className="dot" />
            {m.who}
          </div>
          <div className="body">{m.body}</div>
          <div className="meta">
            <span>{m.t}</span>
            <span>· accept</span>
            <span>· dismiss</span>
          </div>
        </div>
      ))
    )}
  </div>
);
