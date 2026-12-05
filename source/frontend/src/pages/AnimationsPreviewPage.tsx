/**
 * Dev only (#/dev/animations): every compiled Figma animation (features/animations/data), playing, with a pause
 * switch, to check them against the prototype.
 */
import { useState } from "react";
import { FigmaStage, type AnimationData } from "@/features/animations";

const all = Object.values(import.meta.glob<{ default: AnimationData }>("../features/animations/data/*.json", { eager: true })).map((m) => m.default);

export default function AnimationsPreviewPage() {
  const [playing, setPlaying] = useState(true);
  return (
    <main style={{ padding: 24, display: "grid", gap: 24 }}>
      <h1 style={{ margin: 0 }}>Animations</h1>
      <label>
        <input type="checkbox" checked={playing} onChange={(e) => setPlaying(e.target.checked)} /> Playing
      </label>
      {all.map((a) => (
        <section key={a.name}>
          <h2 style={{ margin: "0 0 8px" }}>
            {a.name} <small>({a.frames.length} frames, {a.steps.reduce((t, s) => t + s.hold + s.dur, 0)} ms)</small>
          </h2>
          <FigmaStage data={a} playing={playing} label={a.name} style={{ width: "min(100%, 860px)", aspectRatio: `${a.width} / ${a.height}`, border: "1px solid #8884" }} />
        </section>
      ))}
    </main>
  );
}
