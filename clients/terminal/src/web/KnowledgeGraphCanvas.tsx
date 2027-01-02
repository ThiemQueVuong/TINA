"use client";
/** KnowledgeGraphCanvas — Calm architectural Knowledge Graph (default) + Columns mode.
 *  - Graph view: On-demand HTML5 Canvas force-directed graph on a subtle architectural dot-grid,
 *    editorial desaturated palette, OKF v0.3 trust/lifecycle rings, subtle curved edges with
 *    1-hop neighborhood focus, draggable spring nodes, cursor-anchored wheel zoom, and 0% idle CPU.
 *  - Smart default: Focuses on Connected nodes when links exist so orphan notes don't clutter the canvas;
 *    All / Unlinked / Focus toggles stay 1 click away. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { KnowledgeIcon, type KnowledgeIconName } from "./okf-workspace/KnowledgeIcon";
import { CompanyLogo, SourceBrandMark, resolveMeetingBrand } from "./okf-workspace/OkfBrandMarks";
import type { OkfMeetingPlatformRef } from "./okf-workspace/okfWorkspaceModel";
import { ScrollArea } from "../ui-kit/ScrollArea";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import { LucianCheckbox } from "./lucian/LucianFormControls";
import { friendlyEntityLaneLabel, friendlyEntityType } from "./knowledgeFriendly";
import { getPersonAvatarTone, getRecordMonogram } from "./okf-workspace/okfWorkspaceModel";
import {
  buildConstellationGraph,
  computeFitCamera,
  createInitialSimulation,
  hitTestSimNode,
  prewarmSimulation,
  stepForceSimulation,
  type CameraTransform,
  type ConstellationGraph,
  type ConstellationNode,
  type ConstellationNodeType,
  type GraphSourceFile,
  type SimNode,
} from "./constellationGraph";
import {
  listWorkspaceTree,
  readWorkspaceFile,
  type WorkspaceOkfStatus,
  type WorkspaceOkfStatusItem,
} from "../surfaces/workspaceApi";
import { presentError } from "../surfaces/apiClient";
import styles from "./knowledgeView.module.css";

export interface GraphSpaceOption {
  id: string;
  slug?: string;
  name: string;
}

type GraphViewMode = "graph" | "columns";
type GraphScopeMode = "connected" | "all" | "unlinked";
type GraphConnectionDirection = "mutual" | "outgoing" | "incoming";

interface GraphInspectorConnection {
  node: ConstellationNode;
  direction: GraphConnectionDirection;
}

function nodeLeadIconName(type: ConstellationNodeType): KnowledgeIconName {
  switch (type) {
    case "meeting":
      return "video";
    case "task":
      return "checkSquare";
    case "project":
      return "project";
    case "organization":
      return "building";
    case "person":
      return "user";
    case "topic":
      return "concept";
    case "tag":
      return "hash";
    default:
      return "fileText";
  }
}

function directionMeta(direction: GraphConnectionDirection): { glyph: string; label: string } {
  if (direction === "mutual") return { glyph: "↔", label: "Linked both ways" };
  if (direction === "outgoing") return { glyph: "→", label: "Links to" };
  return { glyph: "←", label: "Mentioned in" };
}

function renderNodeLeadAvatar(
  node: ConstellationNode,
  size: "hero" | "row" | "mini",
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null,
) {
  if (node.type === "person") {
    const sizeClass =
      size === "hero"
        ? styles.inspectorOrbHero
        : size === "row"
          ? styles.inspectorOrbRow
          : styles.inspectorOrbMini;
    return (
      <span
        className={`${styles.inspectorOrb} ${sizeClass}`}
        aria-hidden="true"
        data-lead-shape="circle"
        data-avatar-style="orb"
        data-person-tone={getPersonAvatarTone(node.title)}
      >
        <span className={styles.inspectorOrbSr}>{getRecordMonogram(node.title)}</span>
      </span>
    );
  }
  if (node.type === "organization") {
    const companyClass =
      size === "hero"
        ? styles.inspectorAvatarCompanyHero
        : size === "row"
          ? styles.inspectorAvatarCompanyRow
          : styles.inspectorAvatarCompanyMini;
    return (
      <CompanyLogo
        name={node.title}
        domain={node.domain}
        logo={node.logo}
        size={size === "hero" ? "lg" : size === "row" ? "sm" : "xs"}
        className={companyClass}
      />
    );
  }
  const meetingBrand =
    node.type === "meeting"
      ? resolveMeetingBrand({
          path: node.path,
          properties: {
            ...(node.meetingUrl ? { meeting_url: node.meetingUrl } : {}),
            ...(node.platform ? { platform: node.platform } : {}),
            ...(node.meetingId ? { meeting_id: node.meetingId } : {}),
          },
          title: node.title,
          meetingId: node.meetingId,
          meetingLookup,
        })
      : null;
  if (size === "hero") {
    return (
      <span className={styles.inspectorAvatarTile} aria-hidden="true" data-lead-shape="tile">
        {meetingBrand ? (
          <SourceBrandMark brand={meetingBrand} size={17} />
        ) : (
          <KnowledgeIcon name={nodeLeadIconName(node.type)} size={17} weight="duotone" />
        )}
      </span>
    );
  }
  if (size === "row") {
    return (
      <span className={styles.inspectorRowIcon} aria-hidden="true">
        {meetingBrand ? (
          <SourceBrandMark brand={meetingBrand} size={13} />
        ) : (
          <KnowledgeIcon name={nodeLeadIconName(node.type)} size={13} />
        )}
      </span>
    );
  }
  return null;
}

const BATCH_SIZE = 10;
const MAX_FILES_PER_SPACE = 160;
const NODE_WIDTH = 192;
const NODE_HEIGHT = 48;
const LANE_STEP = 252;
const ROW_STEP = 74;

/** Restrained architectural palette aligned with TINA's monochrome + sage-teal design language. */
const NODE_COLORS_DARK: Record<ConstellationNodeType, string> = {
  meeting: "#7cc4ac",
  person: "#8fb3cf",
  organization: "#c8a77b",
  project: "#b5a689",
  task: "#88b69f",
  topic: "#b49fb2",
  page: "#8e959c",
  tag: "#747c85",
};

const NODE_COLORS_LIGHT: Record<ConstellationNodeType, string> = {
  meeting: "#1b7462",
  person: "#38688f",
  organization: "#966938",
  project: "#786644",
  task: "#2c7056",
  topic: "#7a5d75",
  page: "#5e6864",
  tag: "#7b8681",
};

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawDiamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  ctx.closePath();
}

function okfBadgeMeta(item: WorkspaceOkfStatusItem | undefined): {
  label: string;
  tone: "verified" | "danger" | "muted";
} | null {
  if (!item) return null;
  if (item.lifecycle_status === "deprecated") return { label: "Deprecated", tone: "muted" };
  if (item.contested) return { label: "Contested", tone: "danger" };
  if (item.trust_tier === "human-reviewed") {
    return item.stale ? { label: "Overdue review", tone: "danger" } : { label: "Human-reviewed", tone: "verified" };
  }
  if (item.trust_tier === "machine-confirmed") return { label: "Machine-confirmed", tone: "muted" };
  return { label: "Needs review", tone: "muted" };
}

interface Position {
  x: number;
  y: number;
}

function edgePath(from: Position, to: Position): string {
  const fromY = from.y + NODE_HEIGHT / 2;
  const toY = to.y + NODE_HEIGHT / 2;
  if (from.x === to.x) {
    const bend = from.x - 46;
    return `M ${from.x} ${fromY} C ${bend} ${fromY}, ${bend} ${toY}, ${from.x} ${toY}`;
  }
  if (from.x < to.x) {
    const gap = to.x - (from.x + NODE_WIDTH);
    const bend = Math.max(30, gap / 2);
    return `M ${from.x + NODE_WIDTH} ${fromY} C ${from.x + NODE_WIDTH + bend} ${fromY}, ${to.x - bend} ${toY}, ${to.x} ${toY}`;
  }
  const gap = from.x - (to.x + NODE_WIDTH);
  const bend = Math.max(30, gap / 2);
  return `M ${from.x} ${fromY} C ${from.x - bend} ${fromY}, ${to.x + NODE_WIDTH + bend} ${toY}, ${to.x + NODE_WIDTH} ${toY}`;
}

function nodeMatches(node: ConstellationNode, needle: string): boolean {
  if (!needle) return true;
  return `${node.title} ${node.type} ${friendlyEntityType(node.type)} ${node.path} ${node.wsName}`
    .toLocaleLowerCase()
    .includes(needle);
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function KnowledgeGraphCanvas({
  activeSpaceId = "personal",
  slug,
  workspaceName,
  availableSpaces,
  okfStatus = null,
  meetingLookup = null,
  isReadOnly,
  devView = false,
  copilotOpen = false,
  externalRefreshKey = 0,
  onOpenDocument,
  onAskTina,
  onCreateEntity,
}: {
  activeSpaceId?: string;
  slug?: string;
  workspaceName: string;
  availableSpaces?: GraphSpaceOption[];
  okfStatus?: WorkspaceOkfStatus | null;
  meetingLookup?: ReadonlyMap<string, OkfMeetingPlatformRef> | null;
  isReadOnly: boolean;
  devView?: boolean;
  copilotOpen?: boolean;
  externalRefreshKey?: number;
  onOpenDocument: (path: string, wsId?: string) => void;
  onAskTina: (prompt: string) => void;
  onCreateEntity?: () => void;
}) {
  const markerBase = `wkg-${useId().replace(/:/g, "")}`;
  const inspectorId = `${markerBase}-inspector`;
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const canvasElRef = useRef<HTMLCanvasElement>(null);
  const columnsWrapRef = useRef<HTMLDivElement>(null);
  const requestDrawRef = useRef<() => void>(() => {});

  // ── Display & layout settings ────────────────────────────────────────
  const [viewMode, setViewMode] = useState<GraphViewMode>("graph");
  const [displayOpen, setDisplayOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => !copilotOpen);
  const inspectorOpenRef = useRef(inspectorOpen);
  inspectorOpenRef.current = inspectorOpen;
  const prevCopilotOpenRef = useRef(copilotOpen);
  const restoreInspectorAfterCopilotRef = useRef(false);
  const hasMeasuredCanvasRef = useRef(false);
  const [includePages, setIncludePages] = useState(true);
  const [includeTags, setIncludeTags] = useState(true);
  const [allSpaces, setAllSpaces] = useState(false);
  const [showLabels, setShowLabels] = useState(true);
  const [repulsion, setRepulsion] = useState(2600);
  const [linkDistance, setLinkDistance] = useState(118);

  // ── Data & filters state ─────────────────────────────────────────────
  const [rawFiles, setRawFiles] = useState<GraphSourceFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [query, setQuery] = useState("");
  const [activeType, setActiveType] = useState<string>("all");
  const [scopeMode, setScopeMode] = useState<GraphScopeMode>("connected");
  const userPickedScopeRef = useRef(false);
  const [focusSelected, setFocusSelected] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [columnsZoom, setColumnsZoom] = useState(1);
  const [panning, setPanning] = useState(false);
  const [isLightTheme, setIsLightTheme] = useState(() =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "light",
  );

  // ── Live simulation & camera refs (kept in refs for 60fps canvas loop) ─
  const simRef = useRef<Map<string, SimNode>>(new Map());
  const cameraRef = useRef<CameraTransform>({ tx: 360, ty: 240, scale: 1 });
  const alphaRef = useRef<number>(0);
  const dragNodeRef = useRef<{ id: string; moved: boolean } | null>(null);
  const panCanvasRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const columnsPanRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number } | null>(null);
  const lastClickRef = useRef<{ id: string; time: number } | null>(null);
  const viewportRef = useRef<{ w: number; h: number }>({ w: 720, h: 480 });

  // Track light/dark theme dynamically
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTheme = () => setIsLightTheme(document.documentElement.dataset.theme === "light");
    syncTheme();
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  // Auto-collapse inspector when Ask Tina drawer opens so the map stays spacious,
  // and restore it when Ask Tina closes unless the user manually toggled it in between.
  useEffect(() => {
    const prev = prevCopilotOpenRef.current;
    prevCopilotOpenRef.current = copilotOpen;
    if (!prev && copilotOpen) {
      restoreInspectorAfterCopilotRef.current = inspectorOpenRef.current;
      if (inspectorOpenRef.current) setInspectorOpen(false);
    } else if (prev && !copilotOpen) {
      if (restoreInspectorAfterCopilotRef.current) {
        setInspectorOpen(true);
      }
      restoreInspectorAfterCopilotRef.current = false;
    }
  }, [copilotOpen]);

  const handleToggleInspector = useCallback((nextOpen: boolean) => {
    restoreInspectorAfterCopilotRef.current = false;
    setInspectorOpen(nextOpen);
  }, []);

  // Close Display popover on Escape or outside click
  useEffect(() => {
    if (!displayOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDisplayOpen(false);
    };
    const onClick = () => setDisplayOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [displayOpen]);

  // ── Load Markdown files from active space OR all spaces ──────────────
  const spacesToLoad = useMemo<GraphSpaceOption[]>(() => {
    if (allSpaces && availableSpaces && availableSpaces.length > 0) {
      return availableSpaces;
    }
    return [{ id: activeSpaceId, slug, name: workspaceName }];
  }, [allSpaces, availableSpaces, activeSpaceId, slug, workspaceName]);

  const spacesKey = useMemo(
    () => spacesToLoad.map((s) => `${s.id}:${s.slug ?? ""}`).join("|"),
    [spacesToLoad],
  );

  const prevSpaceKeyRef = useRef(`${activeSpaceId}:${slug ?? ""}`);

  useEffect(() => {
    const nextSpaceKey = `${activeSpaceId}:${slug ?? ""}`;
    if (prevSpaceKeyRef.current !== nextSpaceKey) {
      prevSpaceKeyRef.current = nextSpaceKey;
      userPickedScopeRef.current = false;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    setActiveType("all");
    setFocusSelected(false);

    void (async () => {
      const collected: GraphSourceFile[] = [];
      for (const space of spacesToLoad) {
        const opts = space.slug ? { slug: space.slug } : undefined;
        let tree: string[] = [];
        try {
          tree = await listWorkspaceTree(opts);
        } catch {
          if (!allSpaces) throw new Error(`Could not list files in ${space.name}.`);
          continue;
        }
        const mdPaths = tree.filter((p) => p.toLowerCase().endsWith(".md")).slice(0, MAX_FILES_PER_SPACE);
        for (let offset = 0; offset < mdPaths.length; offset += BATCH_SIZE) {
          const batch = await Promise.all(
            mdPaths.slice(offset, offset + BATCH_SIZE).map(async (path) => ({
              wsId: space.id,
              wsSlug: space.slug,
              wsName: space.name,
              path,
              content: await readWorkspaceFile(path, opts).catch(() => null),
            })),
          );
          if (!alive) return;
          collected.push(...batch);
        }
      }
      if (alive) setRawFiles(collected);
    })()
      .catch((err: unknown) => {
        if (alive) setError(presentError(err).headline);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [spacesKey, allSpaces, refreshKey, externalRefreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Build Constellation Graph reactively from loaded files ───────────
  const graph = useMemo<ConstellationGraph>(
    () =>
      buildConstellationGraph(rawFiles, {
        includePages,
        includeTags,
        includeSystem: devView,
      }),
    [rawFiles, includePages, includeTags, devView],
  );

  const okfByPath = useMemo(() => {
    const map = new Map<string, WorkspaceOkfStatusItem>();
    for (const item of okfStatus?.items ?? []) {
      if (item && typeof item.path === "string" && item.path.trim()) {
        map.set(item.path.replace(/^\/+/, ""), item);
      }
    }
    return map;
  }, [okfStatus]);

  const unlinkedCount = useMemo(
    () => graph.nodes.filter((n) => n.degree === 0).length,
    [graph],
  );
  const connectedCount = graph.nodes.length - unlinkedCount;
  const fileNodeCount = useMemo(
    () => graph.nodes.filter((n) => !n.isTag).length,
    [graph],
  );
  const tagNodeCount = graph.nodes.length - fileNodeCount;

  // Smart default scope: show Connected nodes when links exist so orphan items never drown the graph;
  // fall back to All when a space has no links yet.
  useEffect(() => {
    if (loading || userPickedScopeRef.current) return;
    setScopeMode(connectedCount > 0 ? "connected" : "all");
  }, [loading, connectedCount]);

  const neighborSet = useMemo(() => {
    if (!focusSelected || !selectedId) return null;
    const set = new Set<string>([selectedId]);
    for (const edge of graph.edges) {
      if (edge.from === selectedId) set.add(edge.to);
      if (edge.to === selectedId) set.add(edge.from);
    }
    return set;
  }, [focusSelected, selectedId, graph]);

  const allTypes = useMemo(() => {
    const counts = new Map<ConstellationNodeType, number>();
    for (const node of graph.nodes) {
      counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [graph]);

  const visibleNodes = useMemo(() => {
    let nodes = graph.nodes;
    if (activeType !== "all") nodes = nodes.filter((n) => n.type === activeType);
    if (scopeMode === "unlinked") nodes = nodes.filter((n) => n.degree === 0);
    if (scopeMode === "connected") nodes = nodes.filter((n) => n.degree > 0);
    if (neighborSet) nodes = nodes.filter((n) => neighborSet.has(n.id));
    return nodes;
  }, [graph, activeType, scopeMode, neighborSet]);

  const needle = query.trim().toLocaleLowerCase();
  const matchingIds = useMemo(
    () => new Set(visibleNodes.filter((n) => nodeMatches(n, needle)).map((n) => n.id)),
    [visibleNodes, needle],
  );

  useEffect(() => {
    if (!visibleNodes.length) {
      if (!focusSelected) setSelectedId(null);
      return;
    }
    if (!selectedId || !visibleNodes.some((n) => n.id === selectedId)) {
      setSelectedId([...matchingIds][0] ?? visibleNodes[0]?.id ?? null);
    }
  }, [visibleNodes, matchingIds, selectedId, focusSelected]);

  const visibleIdSet = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);
  const visibleEdges = useMemo(
    () => graph.edges.filter((e) => visibleIdSet.has(e.from) && visibleIdSet.has(e.to)),
    [graph, visibleIdSet],
  );

  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const selected = (selectedId ? byId.get(selectedId) : null) ?? null;

  const linksTo = useMemo(
    () =>
      graph.edges
        .filter((e) => e.from === selectedId)
        .map((e) => byId.get(e.to))
        .filter((n): n is ConstellationNode => Boolean(n)),
    [graph, selectedId, byId],
  );
  const linkedFrom = useMemo(
    () =>
      graph.edges
        .filter((e) => e.to === selectedId)
        .map((e) => byId.get(e.from))
        .filter((n): n is ConstellationNode => Boolean(n)),
    [graph, selectedId, byId],
  );

  const { inspectorConnections, inspectorTags } = useMemo(() => {
    if (!selected) {
      return {
        inspectorConnections: [] as GraphInspectorConnection[],
        inspectorTags: [] as ConstellationNode[],
      };
    }
    const outgoingIds = new Set(linksTo.map((n) => n.id));
    const incomingIds = new Set(linkedFrom.map((n) => n.id));
    const allIds = new Set<string>([...outgoingIds, ...incomingIds]);
    allIds.delete(selected.id);

    const connections: GraphInspectorConnection[] = [];
    const tags: ConstellationNode[] = [];
    for (const id of allIds) {
      const node = byId.get(id);
      if (!node) continue;
      if (!selected.isTag && node.isTag) {
        tags.push(node);
        continue;
      }
      const out = outgoingIds.has(id);
      const inc = incomingIds.has(id);
      const direction: GraphConnectionDirection = out && inc ? "mutual" : out ? "outgoing" : "incoming";
      connections.push({ node, direction });
    }
    const dirRank: Record<GraphConnectionDirection, number> = { mutual: 0, outgoing: 1, incoming: 2 };
    connections.sort(
      (a, b) => dirRank[a.direction] - dirRank[b.direction] || a.node.title.localeCompare(b.node.title),
    );
    tags.sort((a, b) => a.title.localeCompare(b.title));
    return { inspectorConnections: connections, inspectorTags: tags };
  }, [selected, linksTo, linkedFrom, byId]);

  // ── Fit to View helper ───────────────────────────────────────────────
  const fitConstellation = useCallback(() => {
    const wrap = canvasWrapRef.current;
    const w = wrap?.clientWidth || viewportRef.current.w || 720;
    const h = wrap?.clientHeight || viewportRef.current.h || 480;
    viewportRef.current = { w, h };
    const cam = computeFitCamera(simRef.current, w, h);
    cameraRef.current = cam;
    setZoomPercent(Math.round(cam.scale * 100));
    requestDrawRef.current();
  }, []);

  // Re-initialize & pre-warm physics whenever visible graph topology changes
  const topologySig = useMemo(
    () => visibleNodes.map((n) => `${n.id}:${n.degree}`).join(","),
    [visibleNodes],
  );

  useEffect(() => {
    const sim = createInitialSimulation(visibleNodes);
    prewarmSimulation(sim, visibleEdges, { repulsion, linkDistance }, 95);
    simRef.current = sim;
    alphaRef.current = 0.24;
    fitConstellation();
    requestDrawRef.current();
  }, [topologySig]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reheat physics smoothly when Repulsion / Link Length sliders move
  useEffect(() => {
    if (simRef.current.size > 0) {
      alphaRef.current = Math.max(alphaRef.current, 0.42);
      requestDrawRef.current();
    }
  }, [repulsion, linkDistance]);

  // ── Columns mode layout (optional structured lane view) ──────────────
  const lanes = useMemo(() => {
    const byType = new Map<ConstellationNodeType, ConstellationNode[]>();
    for (const node of visibleNodes) {
      byType.set(node.type, [...(byType.get(node.type) ?? []), node]);
    }
    return [...byType.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, nodes]) => ({
        type,
        nodes: [...nodes].sort(
          (a, b) =>
            Number(matchingIds.has(b.id)) - Number(matchingIds.has(a.id)) ||
            a.title.localeCompare(b.title),
        ),
      }));
  }, [visibleNodes, matchingIds]);

  const columnPositions = useMemo(() => {
    const pos = new Map<string, Position>();
    lanes.forEach((lane, laneIdx) => {
      lane.nodes.forEach((node, rowIdx) => {
        pos.set(node.id, { x: 36 + laneIdx * LANE_STEP, y: 60 + rowIdx * ROW_STEP });
      });
    });
    return pos;
  }, [lanes]);

  const rawWidth = Math.max(620, 36 + Math.max(0, lanes.length - 1) * LANE_STEP + NODE_WIDTH + 92);
  const rawHeight = Math.max(380, 108 + Math.max(0, ...lanes.map((l) => l.nodes.length)) * ROW_STEP);

  // Auto-fit Columns view cleanly on narrow viewports so the rightmost lane is never clipped under the inspector.
  const autoFitColumnsDoneRef = useRef(false);
  useEffect(() => {
    if (viewMode !== "columns") {
      autoFitColumnsDoneRef.current = false;
      return;
    }
    if (autoFitColumnsDoneRef.current) return;
    const el = columnsWrapRef.current;
    if (!el || el.clientWidth <= 100) return;
    autoFitColumnsDoneRef.current = true;
    const availW = Math.max(320, el.clientWidth - 28);
    if (rawWidth > availW) {
      const next = Math.max(0.55, Math.min(1, Number((availW / rawWidth).toFixed(2))));
      setColumnsZoom(next);
    }
  }, [viewMode, rawWidth, inspectorOpen]);

  const handleFitToView = useCallback(() => {
    if (viewMode === "graph") {
      fitConstellation();
      return;
    }
    const el = columnsWrapRef.current;
    if (!el) return;
    const availW = Math.max(320, el.clientWidth - 24);
    const availH = Math.max(260, el.clientHeight - 24);
    const next = Math.min(availW / rawWidth, availH / rawHeight, 1.15);
    setColumnsZoom(Math.max(0.45, Number(next.toFixed(2))));
    el.scrollTo?.({ left: 0, top: 0, behavior: "smooth" });
  }, [viewMode, fitConstellation, rawWidth, rawHeight]);

  const stepZoom = useCallback(
    (factor: number) => {
      if (viewMode === "columns") {
        setColumnsZoom((z) => Math.max(0.45, Math.min(1.45, Number((z * factor).toFixed(2)))));
        return;
      }
      const { w, h } = viewportRef.current;
      const cam = cameraRef.current;
      const nextScale = Math.max(0.25, Math.min(3.2, cam.scale * factor));
      const cx = w / 2;
      const cy = h / 2;
      const wx = (cx - cam.tx) / cam.scale;
      const wy = (cy - cam.ty) / cam.scale;
      cameraRef.current = {
        scale: nextScale,
        tx: cx - wx * nextScale,
        ty: cy - wy * nextScale,
      };
      setZoomPercent(Math.round(nextScale * 100));
      requestDrawRef.current();
    },
    [viewMode],
  );

  // ── On-Demand Architectural HTML5 Canvas Renderer (0% Idle CPU) ─────
  const renderStateRef = useRef({
    visibleNodes,
    visibleEdges,
    selectedId,
    hoveredId,
    matchingIds,
    needle,
    showLabels,
    repulsion,
    linkDistance,
    isLightTheme,
    okfByPath,
    activeSpaceId,
  });
  renderStateRef.current = {
    visibleNodes,
    visibleEdges,
    selectedId,
    hoveredId,
    matchingIds,
    needle,
    showLabels,
    repulsion,
    linkDistance,
    isLightTheme,
    okfByPath,
    activeSpaceId,
  };

  useEffect(() => {
    requestDrawRef.current();
  }, [selectedId, hoveredId, needle, showLabels, isLightTheme, okfByPath, activeSpaceId, visibleNodes, visibleEdges]);

  useEffect(() => {
    if (viewMode !== "graph" || loading || error || visibleNodes.length === 0) return;
    const wrap = canvasWrapRef.current;
    const canvas = canvasElRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;

    const syncCanvasSize = () => {
      const w = Math.max(300, wrap.clientWidth || 720);
      const h = Math.max(280, wrap.clientHeight || 480);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const prev = viewportRef.current;
      if (hasMeasuredCanvasRef.current && simRef.current.size > 0) {
        const dw = w - prev.w;
        const dh = h - prev.h;
        if (Math.abs(dw) > 1 || Math.abs(dh) > 1) {
          cameraRef.current = {
            ...cameraRef.current,
            tx: cameraRef.current.tx + dw / 2,
            ty: cameraRef.current.ty + dh / 2,
          };
        }
      }
      hasMeasuredCanvasRef.current = true;
      viewportRef.current = { w, h };
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      return { w, h, dpr };
    };

    let cachedSize = syncCanvasSize();
    let rafId = 0;

    const drawFrame = () => {
      rafId = 0;
      const { w, h, dpr } = cachedSize;
      const st = renderStateRef.current;
      const sim = simRef.current;
      const cam = cameraRef.current;

      // Advance force simulation while warm or actively dragging a node
      if (alphaRef.current > 0.004 || dragNodeRef.current) {
        const activeAlpha = dragNodeRef.current ? Math.max(alphaRef.current, 0.2) : alphaRef.current;
        stepForceSimulation(sim, st.visibleEdges, { repulsion: st.repulsion, linkDistance: st.linkDistance }, activeAlpha);
        if (!dragNodeRef.current) {
          alphaRef.current *= 0.955;
          if (alphaRef.current < 0.004) alphaRef.current = 0;
        }
      }

      const palette = st.isLightTheme ? NODE_COLORS_LIGHT : NODE_COLORS_DARK;
      const bgFill = st.isLightTheme ? "#ffffff" : "#111214";
      const mintAccent = st.isLightTheme ? "#146353" : "#91d7be";
      const dangerAccent = st.isLightTheme ? "#c43b42" : "#e58084";
      const focusId = st.hoveredId ?? st.selectedId;

      const focusNeighbors = new Set<string>();
      if (focusId) {
        focusNeighbors.add(focusId);
        for (const e of st.visibleEdges) {
          if (e.from === focusId) focusNeighbors.add(e.to);
          if (e.to === focusId) focusNeighbors.add(e.from);
        }
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 1. Flat Architectural Ground + Subtle World-Anchored Dot Grid
      ctx.fillStyle = bgFill;
      ctx.fillRect(0, 0, w, h);

      const gridStep = Math.max(18, Math.min(44, 28 * cam.scale));
      const offsetX = ((cam.tx % gridStep) + gridStep) % gridStep;
      const offsetY = ((cam.ty % gridStep) + gridStep) % gridStep;
      ctx.fillStyle = st.isLightTheme ? "rgba(17, 24, 21, 0.085)" : "rgba(255, 255, 255, 0.055)";
      for (let gx = offsetX; gx < w; gx += gridStep) {
        for (let gy = offsetY; gy < h; gy += gridStep) {
          ctx.fillRect(Math.round(gx), Math.round(gy), 1, 1);
        }
      }

      // Compute rendered screen coordinates
      const screenPos = new Map<string, { x: number; y: number; r: number }>();
      for (const node of st.visibleNodes) {
        const sn = sim.get(node.id);
        if (!sn) continue;
        const baseR = node.isTag ? Math.max(3.8, sn.radius * 0.72) : sn.radius;
        screenPos.set(node.id, {
          x: sn.x * cam.scale + cam.tx,
          y: sn.y * cam.scale + cam.ty,
          r: Math.max(3.5, baseR * Math.pow(cam.scale, 0.65)),
        });
      }

      // 2. Crisp Hairline Curved Edges (subtle directional arrowhead on focused 1-hop)
      ctx.lineCap = "round";
      for (const edge of st.visibleEdges) {
        const a = screenPos.get(edge.from);
        const b = screenPos.get(edge.to);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 1) continue;

        const touchesFocus = Boolean(focusId && (edge.from === focusId || edge.to === focusId));
        const isDimmed = Boolean(
          (focusId && !touchesFocus) ||
            (st.needle && !st.matchingIds.has(edge.from) && !st.matchingIds.has(edge.to)),
        );

        // Gentle quadratic arc so overlapping edges remain legible
        const curve = Math.min(18, dist * 0.08);
        const mx = (a.x + b.x) / 2 - (dy / dist) * curve;
        const my = (a.y + b.y) / 2 + (dx / dist) * curve;

        ctx.save();
        if (edge.kind === "tag") {
          ctx.setLineDash([3, 3]);
        }
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx, my, b.x, b.y);

        if (touchesFocus) {
          ctx.strokeStyle = st.isLightTheme
            ? edge.kind === "tag"
              ? "rgba(20, 99, 83, 0.45)"
              : "rgba(20, 99, 83, 0.78)"
            : edge.kind === "tag"
              ? "rgba(145, 215, 190, 0.45)"
              : "rgba(145, 215, 190, 0.82)";
          ctx.lineWidth = edge.kind === "tag" ? 1.15 : 1.5;
        } else if (isDimmed) {
          ctx.strokeStyle = st.isLightTheme ? "rgba(17, 24, 21, 0.055)" : "rgba(255, 255, 255, 0.045)";
          ctx.lineWidth = 0.8;
        } else {
          ctx.strokeStyle = st.isLightTheme
            ? edge.kind === "tag"
              ? "rgba(17, 24, 21, 0.1)"
              : "rgba(17, 24, 21, 0.16)"
            : edge.kind === "tag"
              ? "rgba(255, 255, 255, 0.09)"
              : "rgba(255, 255, 255, 0.15)";
          ctx.lineWidth = 1;
        }
        ctx.stroke();

        // Crisp micro-arrowhead at target perimeter for focused document links
        if (touchesFocus && edge.kind !== "tag" && dist > b.r + 16) {
          ctx.setLineDash([]);
          const tx = b.x - mx;
          const ty = b.y - my;
          const ang = Math.atan2(ty, tx);
          const tipDist = b.r + 5.5;
          const tipX = b.x - Math.cos(ang) * tipDist;
          const tipY = b.y - Math.sin(ang) * tipDist;
          const headLen = 5.5;
          ctx.fillStyle = st.isLightTheme ? "rgba(20, 99, 83, 0.85)" : "rgba(145, 215, 190, 0.9)";
          ctx.beginPath();
          ctx.moveTo(tipX, tipY);
          ctx.lineTo(tipX - headLen * Math.cos(ang - 0.48), tipY - headLen * Math.sin(ang - 0.48));
          ctx.lineTo(tipX - headLen * Math.cos(ang + 0.48), tipY - headLen * Math.sin(ang + 0.48));
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }

      // 3. Crisp Architectural Vector Nodes + OKF v0.3 Trust Rings
      for (const node of st.visibleNodes) {
        const pos = screenPos.get(node.id);
        if (!pos) continue;
        const isSel = node.id === st.selectedId;
        const isHov = node.id === st.hoveredId;
        const isNeighbor = Boolean(focusId && focusNeighbors.has(node.id));
        const isDimmed = Boolean(
          (focusId && !isNeighbor) || (st.needle && !st.matchingIds.has(node.id)),
        );
        const baseColor = palette[node.type] ?? palette.page;
        const sameSpaceAsOkf = !st.activeSpaceId || !node.wsId || node.wsId === st.activeSpaceId;
        const okfItem = !node.isTag && node.path && sameSpaceAsOkf ? st.okfByPath.get(node.path.replace(/^\/+/, "")) : undefined;
        const isDeprecated = okfItem?.lifecycle_status === "deprecated";
        const alpha = isDimmed ? 0.16 : isDeprecated ? 0.42 : 1;

        // Clean background cutout stroke so connecting hairlines terminate cleanly at node boundary
        if (node.isTag) {
          drawDiamond(ctx, pos.x, pos.y, pos.r + 1.5);
          ctx.fillStyle = bgFill;
          ctx.fill();
          drawDiamond(ctx, pos.x, pos.y, pos.r);
          ctx.fillStyle = isSel || isHov ? hexToRgba(baseColor, 0.24) : bgFill;
          ctx.fill();
          ctx.strokeStyle = hexToRgba(baseColor, isDimmed ? 0.22 : 0.92);
          ctx.lineWidth = isSel || isHov ? 1.6 : 1.25;
          ctx.stroke();
        } else {
          // Outer OKF v0.3 Trust & Lifecycle Ring
          if (okfItem && !isDimmed && !isDeprecated) {
            ctx.save();
            const ringR = pos.r + 3.2;
            if (okfItem.contested) {
              ctx.strokeStyle = dangerAccent;
              ctx.lineWidth = 1.45;
              ctx.beginPath();
              ctx.arc(pos.x, pos.y, ringR, 0, Math.PI * 2);
              ctx.stroke();
            } else if (okfItem.trust_tier === "human-reviewed") {
              ctx.strokeStyle = okfItem.stale ? dangerAccent : mintAccent;
              ctx.lineWidth = 1.45;
              ctx.beginPath();
              ctx.arc(pos.x, pos.y, ringR, 0, Math.PI * 2);
              ctx.stroke();
            } else if (okfItem.needs_review) {
              ctx.setLineDash([2.2, 2.4]);
              ctx.strokeStyle = st.isLightTheme ? "rgba(17, 24, 21, 0.26)" : "rgba(255, 255, 255, 0.26)";
              ctx.lineWidth = 1.1;
              ctx.beginPath();
              ctx.arc(pos.x, pos.y, ringR, 0, Math.PI * 2);
              ctx.stroke();
            }
            ctx.restore();
          }

          // Node body with subtle surface cutout
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, pos.r, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(baseColor, alpha);
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = bgFill;
          ctx.stroke();
        }

        // Crisp focus/selection ring (zero neon glow)
        if (isSel || isHov) {
          ctx.strokeStyle = mintAccent;
          ctx.lineWidth = isSel ? 1.75 : 1.25;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, pos.r + 6, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // 4. Adaptive Non-Overlapping Labels (clean subtle backdrop, zero dark box clutter)
      if (st.showLabels) {
        const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
        const showAllAtZoom = st.visibleNodes.length <= 36 || cam.scale >= 1.05;

        const activeNode = st.hoveredId ?? st.selectedId;
        if (activeNode) {
          const activePos = screenPos.get(activeNode);
          if (activePos) {
            const pad = activePos.r + 7;
            placedBoxes.push({
              x1: activePos.x - pad,
              y1: activePos.y - pad,
              x2: activePos.x + pad,
              y2: activePos.y + pad,
            });
          }
        }

        const labelOrder = [...st.visibleNodes].sort((a, b) => {
          const score = (n: ConstellationNode) =>
            (n.id === st.hoveredId ? 1000 : 0) +
            (n.id === st.selectedId ? 900 : 0) +
            (focusNeighbors.has(n.id) ? 300 : 0) +
            (st.needle && st.matchingIds.has(n.id) ? 250 : 0) +
            n.degree * 10;
          return score(b) - score(a);
        });

        ctx.textBaseline = "top";
        const overlapsAny = (box: { x1: number; y1: number; x2: number; y2: number }) =>
          placedBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));

        for (const node of labelOrder) {
          const pos = screenPos.get(node.id);
          if (!pos) continue;
          const isForced = node.id === st.hoveredId || node.id === st.selectedId;
          const isNeighbor = Boolean(focusId && focusNeighbors.has(node.id));
          const isSearchHit = Boolean(st.needle && st.matchingIds.has(node.id));
          const isImportant = isForced || isNeighbor || isSearchHit;
          if (!isImportant && !showAllAtZoom && node.degree < 2) continue;

          const isDimmed = Boolean(
            (focusId && !focusNeighbors.has(node.id)) || (st.needle && !st.matchingIds.has(node.id)),
          );
          if (isDimmed && !showAllAtZoom) continue;

          const text = node.title.length > 26 ? `${node.title.slice(0, 25)}…` : node.title;
          const fontSize = isImportant ? 12 : node.degree >= 4 ? 11.5 : 11;
          ctx.font = `${isImportant ? 550 : 450} ${fontSize}px "Inter", -apple-system, BlinkMacSystemFont, sans-serif`;
          const textW = ctx.measureText(text).width;
          const gapY = pos.r + 8;

          const candidates: Array<{
            lx: number;
            ly: number;
            align: CanvasTextAlign;
            box: { x1: number; y1: number; x2: number; y2: number };
          }> = [
            {
              lx: pos.x,
              ly: pos.y + gapY,
              align: "center",
              box: { x1: pos.x - textW / 2 - 5, y1: pos.y + gapY - 2, x2: pos.x + textW / 2 + 5, y2: pos.y + gapY + fontSize + 3 },
            },
            {
              lx: pos.x,
              ly: pos.y - gapY - fontSize,
              align: "center",
              box: { x1: pos.x - textW / 2 - 5, y1: pos.y - gapY - fontSize - 2, x2: pos.x + textW / 2 + 5, y2: pos.y - gapY + 3 },
            },
            {
              lx: pos.x + pos.r + 10,
              ly: pos.y - fontSize / 2,
              align: "left",
              box: { x1: pos.x + pos.r + 6, y1: pos.y - fontSize / 2 - 2, x2: pos.x + pos.r + textW + 15, y2: pos.y + fontSize / 2 + 3 },
            },
            {
              lx: pos.x - pos.r - 10,
              ly: pos.y - fontSize / 2,
              align: "right",
              box: { x1: pos.x - pos.r - textW - 15, y1: pos.y - fontSize / 2 - 2, x2: pos.x - pos.r - 6, y2: pos.y + fontSize / 2 + 3 },
            },
          ];

          const chosen = isForced
            ? candidates[0]
            : candidates.find((c) => !overlapsAny(c.box));
          if (!chosen) continue;

          placedBoxes.push(chosen.box);
          ctx.textAlign = chosen.align;

          if (!isDimmed) {
            drawRoundedRect(
              ctx,
              chosen.box.x1,
              chosen.box.y1,
              chosen.box.x2 - chosen.box.x1,
              chosen.box.y2 - chosen.box.y1,
              4,
            );
            ctx.fillStyle = st.isLightTheme ? "rgba(255, 255, 255, 0.9)" : "rgba(17, 18, 20, 0.84)";
            ctx.fill();
          }

          ctx.fillStyle = st.isLightTheme
            ? isDimmed
              ? "rgba(54, 66, 61, 0.24)"
              : isImportant
                ? "#111815"
                : "#36423d"
            : isDimmed
              ? "rgba(226, 232, 240, 0.22)"
              : isImportant
                ? "#f5f7f6"
                : "rgba(226, 232, 240, 0.78)";
          ctx.fillText(text, chosen.lx, chosen.ly);
        }
      }

      ctx.restore();

      // Keep ticking ONLY while physics simulation is active or user drags a node (0% idle CPU at rest)
      if (alphaRef.current > 0.004 || dragNodeRef.current) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    const scheduleFrame = () => {
      if (!rafId) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    requestDrawRef.current = scheduleFrame;

    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          cachedSize = syncCanvasSize();
          scheduleFrame();
        })
      : null;
    ro?.observe(wrap);

    scheduleFrame();
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      requestDrawRef.current = () => {};
      ro?.disconnect();
    };
  }, [viewMode, loading, error, visibleNodes.length]);

  // ── Canvas Pointer & Wheel Interaction Handlers ──────────────────────
  const localPoint = (e: PointerEvent<HTMLCanvasElement> | WheelEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handleCanvasPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localPoint(e);
    const hitId = hitTestSimNode(simRef.current, cameraRef.current, x, y);
    e.currentTarget.setPointerCapture?.(e.pointerId);

    if (hitId) {
      const sn = simRef.current.get(hitId);
      if (sn) sn.pinned = true;
      dragNodeRef.current = { id: hitId, moved: false };
      setSelectedId(hitId);
      alphaRef.current = Math.max(alphaRef.current, 0.3);
      requestDrawRef.current();
      return;
    }

    panCanvasRef.current = {
      x: e.clientX,
      y: e.clientY,
      tx: cameraRef.current.tx,
      ty: cameraRef.current.ty,
    };
    setPanning(true);
  };

  const handleCanvasPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localPoint(e);

    if (dragNodeRef.current) {
      const sn = simRef.current.get(dragNodeRef.current.id);
      if (sn) {
        const cam = cameraRef.current;
        const wx = (x - cam.tx) / cam.scale;
        const wy = (y - cam.ty) / cam.scale;
        if (Math.hypot(wx - sn.x, wy - sn.y) > 3) dragNodeRef.current.moved = true;
        sn.x = wx;
        sn.y = wy;
        sn.vx = 0;
        sn.vy = 0;
        requestDrawRef.current();
      }
      return;
    }

    if (panCanvasRef.current) {
      cameraRef.current = {
        ...cameraRef.current,
        tx: panCanvasRef.current.tx + (e.clientX - panCanvasRef.current.x),
        ty: panCanvasRef.current.ty + (e.clientY - panCanvasRef.current.y),
      };
      requestDrawRef.current();
      return;
    }

    const hitId = hitTestSimNode(simRef.current, cameraRef.current, x, y);
    if (hitId !== hoveredId) setHoveredId(hitId);
  };

  const handleCanvasPointerUp = () => {
    if (dragNodeRef.current) {
      const { id, moved } = dragNodeRef.current;
      const sn = simRef.current.get(id);
      if (sn) sn.pinned = false;
      dragNodeRef.current = null;

      if (!moved) {
        const now = Date.now();
        if (lastClickRef.current && lastClickRef.current.id === id && now - lastClickRef.current.time < 340) {
          const node = byId.get(id);
          if (node && !node.isTag && node.path) {
            onOpenDocument(node.path, node.wsId);
          } else if (node?.isTag) {
            setFocusSelected((v) => !v);
          }
          lastClickRef.current = null;
        } else {
          lastClickRef.current = { id, time: now };
        }
      }
      return;
    }
    panCanvasRef.current = null;
    setPanning(false);
  };

  const handleCanvasWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const { x, y } = localPoint(e);
    const cam = cameraRef.current;
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const nextScale = Math.max(0.25, Math.min(3.2, cam.scale * factor));
    const wx = (x - cam.tx) / cam.scale;
    const wy = (y - cam.ty) / cam.scale;
    cameraRef.current = {
      scale: nextScale,
      tx: x - wx * nextScale,
      ty: y - wy * nextScale,
    };
    setZoomPercent(Math.round(nextScale * 100));
    requestDrawRef.current();
  };

  // Columns view pan handlers
  const handleColumnsPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-graph-node]")) return;
    const el = columnsWrapRef.current;
    if (!el) return;
    columnsPanRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
    };
    setPanning(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleColumnsPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const pan = columnsPanRef.current;
    const el = columnsWrapRef.current;
    if (!pan || !el) return;
    el.scrollLeft = pan.scrollLeft - (e.clientX - pan.x);
    el.scrollTop = pan.scrollTop - (e.clientY - pan.y);
  };

  const handleColumnsPointerUp = () => {
    columnsPanRef.current = null;
    setPanning(false);
  };

  const activePalette = isLightTheme ? NODE_COLORS_LIGHT : NODE_COLORS_DARK;
  const displayZoomLabel = viewMode === "graph" ? `${zoomPercent}%` : `${Math.round(columnsZoom * 100)}%`;
  const interactionHint =
    viewMode === "graph"
      ? "Drag nodes to arrange · Scroll to zoom · Double-click to open page"
      : "Click a card to highlight links · Double-click to open page · Drag background to pan";

  const selectedOkf =
    selected && !selected.isTag && selected.path && (!activeSpaceId || !selected.wsId || selected.wsId === activeSpaceId)
      ? okfByPath.get(selected.path.replace(/^\/+/, ""))
      : undefined;
  const selectedOkfBadge = okfBadgeMeta(selectedOkf);

  return (
    <section className={styles.graphShell} aria-label="Graph">
      <div className={styles.graphToolbar}>
        <div className={styles.graphToolbarLeft}>
          <div className={styles.graphSearchBox}>
            <KnowledgeIcon name="search" size={13} />
            <input
              type="search"
              aria-label="Filter graph"
              placeholder="Find page, person, tag…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className={styles.graphSearchClear}
                aria-label="Clear filter"
                onClick={() => setQuery("")}
              >
                <KnowledgeIcon name="close" size={11} />
              </button>
            )}
          </div>

          <div className={styles.graphFilterGroup} role="group" aria-label="Quick map filters">
            <button
              type="button"
              className={`${styles.graphSegBtn} ${scopeMode === "connected" && activeType === "all" ? styles.graphSegBtnActive : ""}`}
              disabled={connectedCount === 0}
              onClick={() => {
                userPickedScopeRef.current = true;
                setActiveType("all");
                setScopeMode("connected");
                setFocusSelected(false);
              }}
              title="Show only pages, entities, and tags that have at least one link"
            >
              <span>Connected</span>{" "}
              <span className={styles.graphSegCount}>({connectedCount})</span>
            </button>
            <button
              type="button"
              className={`${styles.graphSegBtn} ${scopeMode === "all" && activeType === "all" ? styles.graphSegBtnActive : ""}`}
              title={tagNodeCount > 0 ? `${fileNodeCount} pages · ${tagNodeCount} tags` : `${fileNodeCount} pages`}
              onClick={() => {
                userPickedScopeRef.current = true;
                setActiveType("all");
                setScopeMode("all");
                setFocusSelected(false);
              }}
            >
              <span>All</span>{" "}
              <span className={styles.graphSegCount}>({graph.nodes.length})</span>
            </button>
            <button
              type="button"
              className={`${styles.graphSegBtn} ${scopeMode === "unlinked" ? styles.graphSegBtnActive : ""}`}
              disabled={unlinkedCount === 0}
              onClick={() => {
                userPickedScopeRef.current = true;
                setActiveType("all");
                setScopeMode("unlinked");
                setFocusSelected(false);
              }}
              title="Show pages that aren't linked to anything yet"
            >
              <span>Unlinked</span>{" "}
              <span className={styles.graphSegCount}>({unlinkedCount})</span>
            </button>
            <button
              type="button"
              className={`${styles.graphSegBtn} ${focusSelected ? styles.graphSegBtnActive : ""}`}
              disabled={!selectedId}
              aria-label="Focus selected"
              onClick={() => {
                setFocusSelected((v) => !v);
              }}
              title="Focus on the selected item and its direct connections"
            >
              <KnowledgeIcon name="filter" size={11} active={focusSelected} />
              <span>Focus</span>
            </button>
          </div>

          {activeType !== "all" && (
            <button
              type="button"
              className={styles.graphActiveFilterChip}
              aria-label={`Clear ${friendlyEntityLaneLabel(activeType)} filter`}
              title="Clear category filter"
              onClick={() => setActiveType("all")}
            >
              <span
                className={styles.legendDot}
                style={{ background: activePalette[activeType as ConstellationNodeType] ?? activePalette.page }}
              />
              <span>{friendlyEntityLaneLabel(activeType)}</span>
              <KnowledgeIcon name="close" size={11} />
            </button>
          )}
        </div>

        <div className={styles.graphToolbarRight}>
          {/* Graph / Columns View Switcher */}
          <div className={styles.graphFilterGroup} role="group" aria-label="Graph layout">
            <button
              type="button"
              aria-pressed={viewMode === "graph"}
              className={`${styles.graphSegBtn} ${viewMode === "graph" ? styles.graphSegBtnActive : ""}`}
              onClick={() => setViewMode("graph")}
            >
              <KnowledgeIcon name="graph" size={12} active={viewMode === "graph"} />
              <span>Graph</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "columns"}
              className={`${styles.graphSegBtn} ${viewMode === "columns" ? styles.graphSegBtnActive : ""}`}
              onClick={() => setViewMode("columns")}
            >
              <KnowledgeIcon name="kanban" size={12} active={viewMode === "columns"} />
              <span>Columns</span>
            </button>
          </div>

          {/* Display Popover */}
          <div style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={`${styles.graphToolBtn} ${displayOpen ? styles.graphToolBtnActive : ""}`}
              aria-haspopup="dialog"
              aria-expanded={displayOpen}
              onClick={() => setDisplayOpen((v) => !v)}
            >
              <KnowledgeIcon name="sliders" size={12} active={displayOpen} />
              <span>Display</span>
            </button>

            {displayOpen && (
              <div className={styles.graphDisplayPopover} role="dialog" aria-label="Graph display settings">
                <div className={styles.displayGroupTitle}>Scope</div>
                <LucianCheckbox
                  className={styles.displayToggle}
                  checked={includePages}
                  onChange={(e) => setIncludePages(e.target.checked)}
                >
                  Include pages &amp; notes
                </LucianCheckbox>
                <LucianCheckbox
                  className={styles.displayToggle}
                  checked={includeTags}
                  onChange={(e) => setIncludeTags(e.target.checked)}
                >
                  Show #tags
                </LucianCheckbox>
                {availableSpaces && availableSpaces.length > 1 && (
                  <LucianCheckbox
                    className={styles.displayToggle}
                    checked={allSpaces}
                    onChange={(e) => setAllSpaces(e.target.checked)}
                  >
                    Show all spaces ({availableSpaces.length})
                  </LucianCheckbox>
                )}

                <div className={styles.wsDropdownDivider} />
                <div className={styles.displayGroupTitle}>Canvas</div>
                <LucianCheckbox
                  className={styles.displayToggle}
                  checked={showLabels}
                  onChange={(e) => setShowLabels(e.target.checked)}
                >
                  Show labels
                </LucianCheckbox>

                {viewMode === "graph" && (
                  <>
                    <div className={styles.wsDropdownDivider} />
                    <div className={styles.displayGroupTitle}>Layout</div>
                    <label className={styles.displaySlider}>
                      <span>Spacing</span>
                      <input
                        type="range"
                        aria-label="Node spacing"
                        min={900}
                        max={4800}
                        step={100}
                        value={repulsion}
                        onChange={(e) => setRepulsion(Number(e.target.value))}
                      />
                    </label>
                    <label className={styles.displaySlider}>
                      <span>Link length</span>
                      <input
                        type="range"
                        aria-label="Link length"
                        min={65}
                        max={190}
                        step={5}
                        value={linkDistance}
                        onChange={(e) => setLinkDistance(Number(e.target.value))}
                      />
                    </label>
                  </>
                )}
              </div>
            )}
          </div>

          <span className={styles.graphToolbarDivider} aria-hidden="true" />

          <button
            type="button"
            className={`${styles.graphToolIconBtn} ${loading ? styles.graphToolSpin : ""}`}
            aria-label={loading ? "Refreshing graph" : "Refresh graph"}
            title="Refresh map"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={loading}
          >
            <KnowledgeIcon name="refresh" size={13} />
          </button>

          <button
            type="button"
            className={`${styles.graphToolBtn} ${inspectorOpen ? styles.graphToolBtnActive : ""}`}
            aria-expanded={inspectorOpen}
            aria-controls={inspectorId}
            aria-label={inspectorOpen ? "Hide item details" : "Show item details"}
            title={inspectorOpen ? "Hide item details panel" : "Show item details panel"}
            disabled={loading || !graph.nodes.length}
            onClick={() => handleToggleInspector(!inspectorOpen)}
          >
            <KnowledgeIcon name="panelRight" size={12} active={inspectorOpen} />
            <span>Details</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className={styles.emptyState} role="status">
          <KnowledgeIcon name="graph" size={24} weight="duotone" />
          <h3>Loading connections…</h3>
          <p>
            Scanning pages, people, projects, and links in {allSpaces ? "all your spaces" : workspaceName}.
          </p>
        </div>
      ) : error ? (
        <div className={styles.emptyState} role="alert">
          <KnowledgeIcon name="alertTriangle" size={24} weight="duotone" />
          <h3>Could not load graph</h3>
          <p>{error}</p>
          <button type="button" className={styles.btn} onClick={() => setRefreshKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      ) : !graph.nodes.length ? (
        <div className={styles.emptyState}>
          <KnowledgeIcon name="graph" size={26} weight="duotone" />
          <h3>No pages to map yet in {workspaceName}</h3>
          <p>
            {devView
              ? "Markdown pages and entity files linked via [[wikilinks]], Markdown links, or #tags appear here automatically."
              : "As you add pages, people, projects, or meeting notes and link them together, their connections appear here automatically."}
          </p>
          {!isReadOnly && onCreateEntity && (
            <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={onCreateEntity}>
              <KnowledgeIcon name="plus" size={14} />
              <span>Create a project page</span>
            </button>
          )}
        </div>
      ) : (
        <div className={`${styles.graphWorkarea} ${!inspectorOpen ? styles.graphWorkareaCollapsed : ""}`}>
          <div className={styles.graphStage}>
            {viewMode === "graph" ? (
              <div ref={canvasWrapRef} className={styles.constellationWrap}>
                <canvas
                  ref={canvasElRef}
                  className={`${styles.constellationCanvas} ${
                    hoveredId ? styles.constellationPointer : panning ? styles.graphCanvasPanning : ""
                  }`}
                  role="img"
                  aria-label={`${allSpaces ? "All spaces" : workspaceName} knowledge graph with ${visibleNodes.length} items`}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={handleCanvasPointerUp}
                  onPointerLeave={() => {
                    if (!dragNodeRef.current) setHoveredId(null);
                  }}
                  onWheel={handleCanvasWheel}
                />

                {/* Keyboard & Screen-Reader Accessible Node Controls */}
                <div className={styles.srOnly} aria-label="Graph items">
                  {visibleNodes.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      aria-label={`${node.title} (${friendlyEntityType(node.type)})`}
                      onClick={() => setSelectedId(node.id)}
                      onDoubleClick={() => {
                        if (!node.isTag && node.path) onOpenDocument(node.path, node.wsId);
                      }}
                    >
                      {node.title}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <ScrollArea
                orientation="both"
                className={`${styles.graphCanvas} ${panning ? styles.graphCanvasPanning : ""}`}
                viewportRef={columnsWrapRef}
                viewportClassName={`${styles.graphCanvasViewport} ${panning ? styles.graphCanvasPanning : ""}`}
                onPointerDown={handleColumnsPointerDown}
                onPointerMove={handleColumnsPointerMove}
                onPointerUp={handleColumnsPointerUp}
                onPointerCancel={handleColumnsPointerUp}
              >
                <div style={{ width: rawWidth * columnsZoom + 24, height: rawHeight * columnsZoom + 56, paddingRight: 24 }}>
                <svg
                  className={styles.graphSvg}
                  width={rawWidth}
                  height={rawHeight}
                  viewBox={`0 0 ${rawWidth} ${rawHeight}`}
                  style={{ transform: `scale(${columnsZoom})` }}
                  role="img"
                  aria-label={`${workspaceName} columns graph with ${visibleNodes.length} items`}
                >
                  <defs>
                    <marker
                      id={`${markerBase}-arrow`}
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--tw-line-strong)" />
                    </marker>
                    <marker
                      id={`${markerBase}-arrow-active`}
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--tw-mint)" />
                    </marker>
                  </defs>

                  {lanes.map((lane, laneIdx) => {
                    const accent = activePalette[lane.type] ?? "#91d7be";
                    return (
                      <g key={lane.type}>
                        <circle cx={42 + laneIdx * LANE_STEP} cy={28} r={4} fill={accent} />
                        <text x={52 + laneIdx * LANE_STEP} y={32} className={styles.laneHeader}>
                          {friendlyEntityLaneLabel(lane.type)} ({lane.nodes.length})
                        </text>
                      </g>
                    );
                  })}

                  {visibleEdges.map((edge) => {
                    const from = columnPositions.get(edge.from);
                    const to = columnPositions.get(edge.to);
                    if (!from || !to) return null;
                    const touchesSelected = selectedId === edge.from || selectedId === edge.to;
                    const cls = selectedId
                      ? touchesSelected
                        ? `${styles.edge} ${styles.edgeActive}`
                        : `${styles.edge} ${styles.edgeDim}`
                      : styles.edge;
                    return (
                      <path
                        key={`${edge.from}->${edge.to}`}
                        d={edgePath(from, to)}
                        className={cls}
                        markerEnd={`url(#${markerBase}-${touchesSelected ? "arrow-active" : "arrow"})`}
                      />
                    );
                  })}

                  {visibleNodes.map((node) => {
                    const pos = columnPositions.get(node.id);
                    if (!pos) return null;
                    const isSel = node.id === selectedId;
                    const dimmed = Boolean(needle && !matchingIds.has(node.id));
                    const accent = activePalette[node.type] ?? "#91d7be";
                    const label = node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
                    const typeLabel = friendlyEntityType(node.type);
                    return (
                      <g
                        key={node.id}
                        data-graph-node="1"
                        transform={`translate(${pos.x}, ${pos.y})`}
                        className={`${styles.nodeGroup} ${isSel ? styles.nodeSelected : ""} ${dimmed ? styles.nodeDim : ""}`}
                        onClick={() => setSelectedId(node.id)}
                        onDoubleClick={() => {
                          if (!node.isTag && node.path) onOpenDocument(node.path, node.wsId);
                        }}
                        role="button"
                        tabIndex={0}
                        aria-label={`${node.title} (${typeLabel})`}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedId(node.id);
                          }
                        }}
                      >
                        <rect className={styles.nodeRect} width={NODE_WIDTH} height={NODE_HEIGHT} rx={10} />
                        <rect x={0} y={10} width={3.5} height={NODE_HEIGHT - 20} rx={2} fill={accent} />
                        <text x={14} y={22} className={styles.nodeTitle}>
                          {label}
                        </text>
                        <text x={14} y={37} className={styles.nodeMeta}>
                          {typeLabel} · {node.degree} {node.degree === 1 ? "connection" : "connections"}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            </ScrollArea>
            )}

            {/* Floating reveal pill when inspector is collapsed */}
            {!inspectorOpen && (
              <button
                type="button"
                className={styles.graphInspectorReveal}
                aria-expanded={false}
                aria-controls={inspectorId}
                aria-label={selected ? `Open details for ${selected.title}` : "Open item details"}
                onClick={() => handleToggleInspector(true)}
              >
                {selected && (
                  <>
                    {selected.type === "person" || selected.type === "organization" ? (
                      renderNodeLeadAvatar(selected, "mini")
                    ) : (
                      <span
                        className={styles.legendDot}
                        style={{ background: activePalette[selected.type] ?? activePalette.page }}
                      />
                    )}
                    <span className={styles.graphInspectorRevealTitle}>{selected.title}</span>
                    <span className={styles.graphInspectorRevealSep} aria-hidden="true">·</span>
                  </>
                )}
                <KnowledgeIcon name="panelRight" size={12} />
                <span>Details</span>
              </button>
            )}

            {/* Bottom Floating Canvas HUD: Category Legend (left) + Zoom & Stats Pill (right) */}
            <div className={styles.graphBottomHud}>
              {allTypes.length > 0 ? (
                <div className={styles.constellationLegend} aria-label="Node categories legend">
                  {allTypes.map(([type, count]) => (
                    <button
                      key={type}
                      type="button"
                      aria-pressed={activeType === type}
                      className={`${styles.legendItem} ${activeType === type ? styles.legendItemActive : ""}`}
                      onClick={() => {
                        userPickedScopeRef.current = true;
                        const next = activeType === type ? "all" : type;
                        setActiveType(next);
                        if (next !== "all") setScopeMode("all");
                      }}
                    >
                      <span
                        className={`${styles.legendDot} ${type === "tag" ? styles.legendDotTag : ""}`}
                        style={
                          type === "tag"
                            ? { borderColor: activePalette[type] ?? activePalette.page }
                            : { background: activePalette[type] ?? activePalette.page }
                        }
                      />
                      <span>{friendlyEntityLaneLabel(type)}</span>
                      <span className={styles.legendCount}>{count}</span>
                    </button>
                  ))}
                  {okfByPath.size > 0 && (
                    <>
                      <span className={styles.graphHudDivider} aria-hidden="true" />
                      <span className={styles.legendRingKey} title="Solid mint ring = Human-reviewed · Dashed ring = Needs review">
                        <span className={styles.legendRingVerified} aria-hidden="true" />
                        <span>Verified</span>
                      </span>
                    </>
                  )}
                </div>
              ) : (
                <span />
              )}

              <div className={styles.graphZoomHud} role="group" aria-label="Map zoom and stats">
                <span
                  className={styles.graphHudStats}
                  title={
                    tagNodeCount > 0
                      ? `${fileNodeCount} pages & entities · ${tagNodeCount} tags total`
                      : `${fileNodeCount} pages & entities total`
                  }
                >
                  {visibleNodes.length} {visibleNodes.length === 1 ? "node" : "nodes"} · {visibleEdges.length}{" "}
                  {visibleEdges.length === 1 ? "link" : "links"}
                </span>
                <span className={styles.graphHudDivider} aria-hidden="true" />
                <button
                  type="button"
                  className={styles.graphHudBtn}
                  aria-label="Zoom out"
                  title="Zoom out"
                  onClick={() => stepZoom(0.84)}
                >
                  −
                </button>
                <button
                  type="button"
                  className={styles.graphHudFitBtn}
                  aria-label="Fit to view"
                  title="Fit map to view"
                  onClick={handleFitToView}
                >
                  {displayZoomLabel} · Fit
                </button>
                <button
                  type="button"
                  className={styles.graphHudBtn}
                  aria-label="Zoom in"
                  title="Zoom in"
                  onClick={() => stepZoom(1.18)}
                >
                  +
                </button>
                <span className={styles.graphHudDivider} aria-hidden="true" />
                <button
                  type="button"
                  className={styles.graphHintBtn}
                  aria-label="Map interaction tips"
                  aria-describedby={`${markerBase}-hint`}
                  title={interactionHint}
                >
                  <KnowledgeIcon name="info" size={12} />
                  <span id={`${markerBase}-hint`} className={styles.graphHintTooltip} role="tooltip">
                    {interactionHint}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Collapsible Right Inspector Panel */}
          {inspectorOpen && (
          <ScrollArea
            orientation="vertical"
            id={inspectorId}
            className={styles.graphInspector}
            viewportClassName={styles.graphInspectorViewport}
            contentClassName={styles.graphInspectorContent}
            viewportProps={{ role: "complementary", "aria-label": "Selected item details" }}
          >
            {selected ? (
              <>
                <div className={styles.graphInspectorHead}>
                  {renderNodeLeadAvatar(selected, "hero", meetingLookup)}
                  <div className={styles.graphInspectorHeadMain}>
                    <h3 className={styles.inspectorTitle}>{selected.title}</h3>
                    <div className={styles.inspectorMetaLine}>
                      <span className={styles.inspectorTypeText}>{friendlyEntityType(selected.type)}</span>
                      {selectedOkfBadge && (
                        <>
                          <span className={styles.graphInspectorRevealSep} aria-hidden="true">·</span>
                          <span
                            className={`${styles.inspectorTrustText} ${
                              selectedOkfBadge.tone === "verified"
                                ? styles.inspectorTrustVerified
                                : selectedOkfBadge.tone === "danger"
                                  ? styles.inspectorTrustDanger
                                  : ""
                            }`}
                          >
                            {selectedOkfBadge.label}
                          </span>
                        </>
                      )}
                      {allSpaces && !selected.isTag && (
                        <>
                          <span className={styles.graphInspectorRevealSep} aria-hidden="true">·</span>
                          <span className={styles.inspectorTypeText}>{selected.wsName}</span>
                        </>
                      )}
                    </div>
                    {devView && selected.path && <div className={styles.inspectorPath}>{selected.path}</div>}
                  </div>
                  <button
                    type="button"
                    className={styles.graphInspectorCloseBtn}
                    aria-label="Close item details"
                    title="Hide details panel"
                    onClick={() => handleToggleInspector(false)}
                  >
                    <KnowledgeIcon name="close" size={13} />
                  </button>
                </div>

                <div className={styles.inspectorActionGrid}>
                  {!selected.isTag && selected.path ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary} ${styles.inspectorActionBtn}`}
                      onClick={() => onOpenDocument(selected.path, selected.wsId)}
                    >
                      <KnowledgeIcon name="fileText" size={14} />
                      <span>Open page</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary} ${styles.inspectorActionBtn}`}
                      onClick={() => setFocusSelected((v) => !v)}
                    >
                      <KnowledgeIcon name="filter" size={14} active={focusSelected} />
                      <span>{focusSelected ? "Show all nodes" : "Focus this tag"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.inspectorActionBtn}`}
                    onClick={() =>
                      onAskTina(
                        selected.isTag
                          ? `Summarize all pages tagged with "${selected.title}" and highlight common themes.`
                          : `Summarize what we know about "${selected.title}" and its related meetings, people, or tasks.`,
                      )
                    }
                  >
                    <TinaPetAvatar size={15} state="idle" animated={false} interactive={false} />
                    <span>Ask Tina</span>
                  </button>
                </div>

                <div className={styles.inspectorGroup} data-testid="graph-inspector-connections">
                  <div className={styles.inspectorGroupTitle}>
                    <span>{selected.isTag ? "Tagged pages" : "Connections"}</span>
                    <span className={styles.inspectorGroupCount}>{inspectorConnections.length}</span>
                  </div>
                  {inspectorConnections.length === 0 ? (
                    <span className={styles.cardSub}>
                      {selected.isTag ? "No pages use this tag yet." : "No linked pages yet."}
                    </span>
                  ) : (
                    <div className={styles.inspectorLinkList}>
                      {inspectorConnections.map(({ node, direction }) => {
                        const dir = directionMeta(direction);
                        return (
                          <button
                            key={node.id}
                            type="button"
                            className={styles.inspectorLinkRow}
                            data-direction={direction}
                            onClick={() => {
                              setActiveType("all");
                              if (node.degree === 0) setScopeMode("all");
                              setSelectedId(node.id);
                            }}
                          >
                            {renderNodeLeadAvatar(node, "row", meetingLookup)}
                            <span className={styles.treeLabel}>{node.title}</span>
                            <span className={styles.inspectorLinkMeta}>
                              <span className={styles.inspectorLinkType}>{friendlyEntityType(node.type)}</span>
                              {!selected.isTag && (
                                <span
                                  className={styles.inspectorDirGlyph}
                                  title={dir.label}
                                  aria-label={dir.label}
                                >
                                  {dir.glyph}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {!selected.isTag && inspectorTags.length > 0 && (
                  <div className={styles.inspectorGroup} data-testid="graph-inspector-tags">
                    <div className={styles.inspectorGroupTitle}>
                      <span>Tags</span>
                      <span className={styles.inspectorGroupCount}>{inspectorTags.length}</span>
                    </div>
                    <div className={styles.inspectorTagList}>
                      {inspectorTags.map((tagNode) => (
                        <button
                          key={tagNode.id}
                          type="button"
                          className={styles.inspectorTagPill}
                          onClick={() => {
                            setActiveType("all");
                            if (tagNode.degree === 0) setScopeMode("all");
                            setSelectedId(tagNode.id);
                          }}
                        >
                          {tagNode.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className={styles.graphInspectorHead}>
                <p className={styles.cardSub}>Select a node on the map to inspect its connections or open the page.</p>
                <button
                  type="button"
                  className={styles.graphInspectorCloseBtn}
                  aria-label="Close item details"
                  title="Hide details panel"
                  onClick={() => handleToggleInspector(false)}
                >
                  <KnowledgeIcon name="close" size={13} />
                </button>
              </div>
            )}
          </ScrollArea>
          )}
        </div>
      )}
    </section>
  );
}
