import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ReplayTimeline } from "@/components/replay/ReplayTimeline";
import { FRAME_COUNT, type ReplayFrame, type ReplayReading } from "./types";

const reading: ReplayReading = {
  id: "internal-service", ts: 34_000, health: "unknown", running: null, total: null,
  samples: 0, cpu: null, memory: null, errors: null, severity: "unknown",
  deploys: [{ id: "internal-service", ts: 34_000, mark: "started" }],
};
const frames: ReplayFrame[] = Array.from({ length: FRAME_COUNT }, (_, index) => ({
  index, start: index * 30_000, end: (index + 1) * 30_000, severity: "unknown",
  readings: index === 1 ? new Map([[reading.id, reading]]) : new Map(),
}));

function render(index: number, playing = false) {
  return renderToStaticMarkup(createElement(ReplayTimeline, {
    frames, index, playing, onSeek: vi.fn(), onToggle: vi.fn(),
  }));
}

describe("Replay timeline", () => {
  it("describes a deploy with no runtime data and provides a native keyboard slider", () => {
    const html = render(1);
    const slider = html.match(/<input [^>]+>/)?.[0];
    expect(slider).toContain('type="range"');
    expect(slider).toContain('min="0" max="59" step="1"');
    expect(slider).toContain('value="1"');
    expect(slider).toContain('aria-label="Replay time"');
    expect(slider).toMatch(/aria-valuetext="[^"]+ local, Idle or unknown · 1 deploy event, interval 2 of 60"/);
    expect(html).not.toContain(reading.id);
  });

  it("labels playback and prevents seeking beyond the first or last interval", () => {
    expect(render(0)).toMatch(/<button [^>]*aria-label="Previous interval"[^>]*disabled/);
    expect(render(0)).toContain('aria-label="Play replay"');
    expect(render(1, true)).toContain('aria-label="Pause replay"');
    const end = render(FRAME_COUNT - 1);
    expect(end).toContain('aria-label="Play from start"');
    expect(end).toMatch(/<button [^>]*aria-label="Next interval"[^>]*disabled/);
    expect(end.match(/disabled=""/g)).toHaveLength(2);
  });

  it("never invents a time selection when the series is empty or the cursor is stale", () => {
    expect(render(FRAME_COUNT)).toBe("");
    expect(renderToStaticMarkup(createElement(ReplayTimeline, {
      frames: [], index: 0, playing: false, onSeek: vi.fn(), onToggle: vi.fn(),
    }))).toBe("");
  });
});
