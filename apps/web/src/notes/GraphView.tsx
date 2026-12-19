// The graph of notes (sigma.js on graphology): every note is a dot, every
// [[link]] a line. Used full size ("Graph" in the notes view) and small, as a
// note's local graph (the note and the notes 1–2 links away).
import { useEffect, useRef, useState } from "react";
import Graph from "graphology";
import forceAtlas2 from "graphology-layout-forceatlas2";
import Sigma from "sigma";
import type { NoteGraph, NoteInfo, NoteKind } from "@appreader/core";

const KIND_COLOR: Record<NoteKind, string> = {
  highlight: "#d4a017",
  note: "#3b6fd8",
  book: "#2f8f5b",
  article: "#5aa37a",
};

export interface GraphViewProps {
  graph: NoteGraph;
  /** Only these notes (by path); every note when left out. */
  only?: Set<string>;
  /** Hide notes with no links at all. */
  hideOrphans?: boolean;
  /** The note shown larger and always labelled (the local graph's centre). */
  focus?: string;
  onOpen: (path: string) => void;
  /** Short accessible name, e.g. "Graph of notes". */
  label: string;
  className?: string;
}

/** A position that doesn't change between renders, so the layout is stable. */
function seed(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

/** Dot radius in pixels: 3 for a note without links, about 6 with 2, 9 with 6, 14 with 20, at most 20. */
export function dotSize(links: number, focus = false): number {
  return Math.min(20, 3 + 2.4 * Math.sqrt(links)) + (focus ? 2 : 0);
}

export function buildGraph(notes: NoteGraph, only?: Set<string>, hideOrphans = false, focus?: string): Graph {
  const g = new Graph({ type: "undirected", multi: false, allowSelfLoops: false });
  const keep = (n: NoteInfo) => !only || only.has(n.path);
  for (const n of notes.notes) if (keep(n)) g.addNode(n.path, { label: n.title, kind: n.kind });
  for (const [a, b] of notes.edges()) if (g.hasNode(a) && g.hasNode(b) && a !== b && !g.hasEdge(a, b)) g.addEdge(a, b);
  if (hideOrphans) for (const n of g.nodes()) if (g.degree(n) === 0 && n !== focus) g.dropNode(n);
  g.forEachNode((n, a) => {
    const kind = a.kind as NoteKind;
    g.mergeNodeAttributes(n, {
      x: seed(n) * 100,
      y: seed(`${n}#y`) * 100,
      // Like Obsidian: a small dot per note, growing with its number of links.
      size: dotSize(g.degree(n), n === focus),
      color: KIND_COLOR[kind] ?? KIND_COLOR.note,
    });
  });
  if (g.order > 1) {
    const iterations = g.order < 300 ? 300 : g.order < 2000 ? 120 : 50;
    forceAtlas2.assign(g, { iterations, settings: { ...forceAtlas2.inferSettings(g), scalingRatio: 8, gravity: 1.5, strongGravityMode: true, barnesHutOptimize: g.order > 500 } });
  }
  return g;
}

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

export function GraphView({ graph, only, hideOrphans, focus, onOpen, label, className }: GraphViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const [failed, setFailed] = useState(false);
  const [count, setCount] = useState({ nodes: 0, edges: 0 });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const g = buildGraph(graph, only, hideOrphans, focus);
    setCount({ nodes: g.order, edges: g.size });
    if (g.order === 0) return;
    let hovered: string | null = null;
    let near = new Set<string>();
    const text = cssVar("--text", "#1f2430");
    const faint = cssVar("--border", "#d9d4c7");
    let sigma: Sigma;
    try {
      sigma = new Sigma(g, el, {
        // Sizes in screen pixels, so a graph of two notes has dots as small as one of two hundred.
        settings: { itemSizesReference: "screen", autoRescaleContent: "nodes", labelRenderedSizeThreshold: 8, renderEdgeLabels: false, stagePadding: 24, allowInvalidContainer: true },
        nodeReducer: (key, data) => {
          const out: Partial<typeof data> = { labelColor: text };
          // A small graph (a note's local graph) names every dot.
          if (key === focus || g.order <= 20) out.labelVisibility = "visible";
          if (hovered) {
            if (key === hovered || near.has(key)) out.labelVisibility = "visible";
            else out.color = faint;
          }
          return out;
        },
        edgeReducer: (key, data) => {
          const [s, t] = g.extremities(key);
          if (hovered && s !== hovered && t !== hovered) return { visibility: "hidden" };
          return { color: hovered ? text : faint, size: hovered ? 1.5 : data.size };
        },
      });
    } catch {
      setFailed(true);
      return;
    }
    sigma.on("enterNode", ({ node }) => {
      hovered = node;
      near = new Set(g.neighbors(node));
      el.style.cursor = "pointer";
      sigma.refresh({ skipIndexation: true });
    });
    sigma.on("leaveNode", () => {
      hovered = null;
      near = new Set();
      el.style.cursor = "";
      sigma.refresh({ skipIndexation: true });
    });
    sigma.on("clickNode", ({ node }) => openRef.current(node));
    // For tests and keyboard users: where each note is drawn.
    Object.assign(el, {
      graphNodes: () => g.nodes(),
      graphEdges: () => g.size,
      graphLinks: (key: string) => (g.hasNode(key) ? g.degree(key) : 0),
      nodeRadius: (key: string) => {
        const d = sigma.getNodeDisplayData(key);
        return d ? sigma.scaleSize(d.size) : null;
      },
      nodeAt: (key: string) => {
        if (!g.hasNode(key)) return null;
        const a = g.getNodeAttributes(key);
        const p = sigma.graphToViewport({ x: a.x as number, y: a.y as number });
        const r = el.getBoundingClientRect();
        return { x: r.left + p.x, y: r.top + p.y };
      },
    });
    return () => sigma.kill();
  }, [graph, only, hideOrphans, focus]);

  if (failed) {
    return <p className="muted graph-empty">The graph can't be drawn here (this device has no WebGL).</p>;
  }
  return (
    <div className={`graph-wrap ${className ?? ""}`}>
      <div ref={box} className="graph-canvas" role="img" aria-label={`${label}: ${count.nodes} notes, ${count.edges} links`} data-nodes={count.nodes} data-edges={count.edges} />
      {count.nodes === 0 && <p className="muted graph-empty">No linked notes yet. Link notes with [[ ]] and they show here.</p>}
      <ul className="graph-legend" aria-hidden="true">
        {(["note", "highlight", "book"] as NoteKind[]).map((k) => (
          <li key={k}>
            <span className="dot" style={{ background: KIND_COLOR[k] }} />
            {k === "note" ? "My notes" : k === "highlight" ? "Highlights" : "Books & pages"}
          </li>
        ))}
      </ul>
    </div>
  );
}
