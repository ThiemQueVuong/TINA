"use client";
/** KnowledgeIcon — Unified Phosphor icon primitive for TINA Knowledge & Memory.
 *  Replaces mixed Lucide/Tabler/custom SVG paths across the OKF workspace with a single
 *  cohesive 256×256 Phosphor family and native regular → duotone active states. */
import type { CSSProperties } from "react";
import {
  ArrowCounterClockwiseIcon,
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  ArrowsClockwiseIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  BookOpenTextIcon,
  BooksIcon,
  BrainIcon,
  BriefcaseIcon,
  BuildingsIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  CheckIcon,
  CheckSquareOffsetIcon,
  CircleNotchIcon,
  ClockIcon,
  CodeIcon,
  CompassIcon,
  CopyIcon,
  CornersInIcon,
  CornersOutIcon,
  CubeIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  FileTextIcon,
  FolderSimpleIcon,
  FunnelSimpleIcon,
  GearSixIcon,
  GithubLogoIcon,
  GraphIcon,
  HashIcon,
  HouseIcon,
  InfoIcon,
  KanbanIcon,
  LinkSimpleIcon,
  ListChecksIcon,
  ListIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  NotePencilIcon,
  PaletteIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  ScalesIcon,
  ShareNetworkIcon,
  ShieldCheckIcon,
  SidebarSimpleIcon,
  SignOutIcon,
  SlidersHorizontalIcon,
  SparkleIcon,
  StackIcon,
  StopIcon,
  TableIcon,
  TerminalWindowIcon,
  TrashIcon,
  TrayIcon,
  TreeViewIcon,
  UploadSimpleIcon,
  UserIcon,
  UsersThreeIcon,
  VideoCameraIcon,
  WarningCircleIcon,
  WarningIcon,
  XIcon,
} from "@phosphor-icons/react/ssr";
import type { Icon as PhosphorIcon, IconWeight } from "@phosphor-icons/react";
import { formatWorkspaceDisplay } from "../workspaceIcons";

export type KnowledgeIconName =
  | "books"
  | "bookOpen"
  | "needsReview"
  | "graph"
  | "building"
  | "user"
  | "users"
  | "video"
  | "decision"
  | "shield"
  | "checkSquare"
  | "project"
  | "concept"
  | "hash"
  | "fileText"
  | "notePencil"
  | "memory"
  | "fileTree"
  | "table"
  | "kanban"
  | "layers"
  | "folder"
  | "home"
  | "settings"
  | "sliders"
  | "terminal"
  | "sidebar"
  | "panelRight"
  | "search"
  | "close"
  | "plus"
  | "check"
  | "chevronRight"
  | "chevronLeft"
  | "chevronDown"
  | "chevronUp"
  | "arrowLeft"
  | "arrowUpRight"
  | "sendUp"
  | "externalLink"
  | "filter"
  | "sparkleSmall"
  | "list"
  | "listChecks"
  | "edit"
  | "copy"
  | "trash"
  | "refresh"
  | "rotateCcw"
  | "clock"
  | "link"
  | "share"
  | "download"
  | "upload"
  | "moreHorizontal"
  | "maximize"
  | "minimize"
  | "info"
  | "alertTriangle"
  | "alertCircle"
  | "play"
  | "stop"
  | "pause"
  | "loader"
  | "logout"
  | "github"
  | "code"
  | "compass"
  | "palette"
  | "megaphone"
  | "network";

const PHOSPHOR_ICONS: Record<KnowledgeIconName, PhosphorIcon> = {
  books: BooksIcon,
  bookOpen: BookOpenTextIcon,
  needsReview: TrayIcon,
  graph: GraphIcon,
  building: BuildingsIcon,
  user: UserIcon,
  users: UsersThreeIcon,
  video: VideoCameraIcon,
  decision: ScalesIcon,
  shield: ShieldCheckIcon,
  checkSquare: CheckSquareOffsetIcon,
  project: BriefcaseIcon,
  concept: CubeIcon,
  hash: HashIcon,
  fileText: FileTextIcon,
  notePencil: NotePencilIcon,
  memory: BrainIcon,
  fileTree: TreeViewIcon,
  table: TableIcon,
  kanban: KanbanIcon,
  layers: StackIcon,
  folder: FolderSimpleIcon,
  home: HouseIcon,
  settings: GearSixIcon,
  sliders: SlidersHorizontalIcon,
  terminal: TerminalWindowIcon,
  sidebar: SidebarSimpleIcon,
  panelRight: SidebarSimpleIcon,
  search: MagnifyingGlassIcon,
  close: XIcon,
  plus: PlusIcon,
  check: CheckIcon,
  chevronRight: CaretRightIcon,
  chevronLeft: CaretLeftIcon,
  chevronDown: CaretDownIcon,
  chevronUp: CaretUpIcon,
  arrowLeft: ArrowLeftIcon,
  arrowUpRight: ArrowUpRightIcon,
  sendUp: ArrowUpIcon,
  externalLink: ArrowSquareOutIcon,
  filter: FunnelSimpleIcon,
  sparkleSmall: SparkleIcon,
  list: ListIcon,
  listChecks: ListChecksIcon,
  edit: PencilSimpleIcon,
  copy: CopyIcon,
  trash: TrashIcon,
  refresh: ArrowsClockwiseIcon,
  rotateCcw: ArrowCounterClockwiseIcon,
  clock: ClockIcon,
  link: LinkSimpleIcon,
  share: ShareNetworkIcon,
  download: DownloadSimpleIcon,
  upload: UploadSimpleIcon,
  moreHorizontal: DotsThreeIcon,
  maximize: CornersOutIcon,
  minimize: CornersInIcon,
  info: InfoIcon,
  alertTriangle: WarningIcon,
  alertCircle: WarningCircleIcon,
  play: PlayIcon,
  stop: StopIcon,
  pause: PauseIcon,
  loader: CircleNotchIcon,
  logout: SignOutIcon,
  github: GithubLogoIcon,
  code: CodeIcon,
  compass: CompassIcon,
  palette: PaletteIcon,
  megaphone: MegaphoneIcon,
  network: GraphIcon,
};

export function resolveKnowledgeSpaceIconName(label: string): KnowledgeIconName {
  const normalized = ` ${formatWorkspaceDisplay(label).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (/\b(dev|developer|developers|eng|engineer|engineering|tech|code|coding|infra|backend|frontend|fullstack|platform|cloud|data|ai|ml|api|sdk|core|system|systems)\b/.test(normalized)) {
    return "code";
  }
  if (/\b(design|designer|ui|ux|creative|brand|art|studio)\b/.test(normalized)) {
    return "palette";
  }
  if (/\b(product|roadmap|strategy|plan|planning|growth|pm)\b/.test(normalized)) {
    return "compass";
  }
  if (/\b(sales|biz|business|revenue|deal|deals|finance|legal|exec|admin|client|clients|customer|customers)\b/.test(normalized)) {
    return "project";
  }
  if (/\b(marketing|mkt|content|social|pr|comms|media|launch)\b/.test(normalized)) {
    return "megaphone";
  }
  if (/\b(sec|security|trust|compliance|qa|audit|risk|privacy)\b/.test(normalized)) {
    return "shield";
  }
  if (/\b(team|hr|people|ops|guild|community|meeting|meetings)\b/.test(normalized)) {
    return "users";
  }
  return "kanban";
}

export interface KnowledgeIconProps {
  name: KnowledgeIconName;
  size?: number;
  /** Explicit Phosphor weight. Overrides `active`. Defaults to `"regular"`. */
  weight?: IconWeight;
  /** Convenience active-state toggle: shifts `"regular"` → `"duotone"` when `weight` is omitted. */
  active?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function KnowledgeIcon({
  name,
  size = 16,
  weight,
  active = false,
  className,
  style,
}: KnowledgeIconProps) {
  const Icon = PHOSPHOR_ICONS[name];
  const resolvedWeight: IconWeight = weight ?? (active ? "duotone" : "regular");
  const isRightPanel = name === "panelRight";
  const mergedStyle: CSSProperties | undefined = isRightPanel
    ? {
        ...style,
        transform: style?.transform ? `${style.transform} scaleX(-1)` : "scaleX(-1)",
      }
    : style;

  return (
    <Icon
      size={size}
      weight={resolvedWeight}
      className={className}
      style={mergedStyle}
      aria-hidden="true"
      data-icon-family="phosphor"
      data-icon-name={name}
      data-icon-weight={resolvedWeight}
    />
  );
}
