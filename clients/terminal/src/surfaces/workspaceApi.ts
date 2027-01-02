/** workspaceApi — the Workspace surface's data-access (its clean SoC boundary), isolation-testable.
 *
 *  The user's workspace (git KG) is reached via the ONE gateway edge under /api/workspace/* with NO
 *  `subject`: the gateway injects X-User-Id and agent-api derives the user's single workspace from it
 *  (P20). FAIL-LOUD (P18): a backend/network error THROWS (via apiClient) so the surface can show it —
 *  except a genuine 404 on a file read, which is a legit "no such file" → null. Proven in workspaceApi.test.ts. */
import { ApiError, getJson, readApiFailure } from "./apiClient";
import { endpointLabel, track } from "@/app/analytics";

// `kind` classifies the committing principal (server-side, D4 attribution): `you` = the caller's own
// agent write · `member` = ANOTHER member's agent push to a shared workspace · `system` = platform/seed
// plumbing. `author` is the principal's display id. Optional so a pre-upgrade agent-api still parses.
export interface GitCommit { sha: string; msg: string; when: string; author?: string; kind?: "you" | "member" | "system"; files?: string[]; ts?: number }
export interface GitState { branch: string; changes: { path: string; kind: string }[]; commits: GitCommit[] }

/** Read a file's content. A 404 → null (legit "not found"); ANY other failure throws (loud).
 *  `slug` (Lane A) targets a SHARED workspace the caller is a member of; omitted → the caller's own ws. */
export async function readWorkspaceFile(path: string, opts?: { slug?: string }): Promise<string | null> {
  const q = opts?.slug ? `&slug=${encodeURIComponent(opts.slug)}` : "";
  try {
    const data = await getJson<{ content?: string }>(`/api/workspace/file?path=${encodeURIComponent(path)}${q}`);
    return data.content ?? "";
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

/** Materialize the user's workspace from the seed template — POST /api/workspace/init (idempotent: an
 *  existing workspace is returned untouched, `seeded:false`). `seeded` is true only on first creation. */
export async function initWorkspace(): Promise<{ workspace: string; seeded: boolean; already_initialized: boolean }> {
  return getJson(`/api/workspace/init`, { method: "POST" });
}

export interface WorkspaceSlot { repo: string | null; ref: string | null; name?: string; nested?: boolean; archived?: boolean }

/** Archive (collapse, keep the data) or un-archive one of your workspaces. */
export async function archiveWorkspace(slug: string, archived: boolean): Promise<{ slug: string; archived: boolean }> {
  return getJson(`/api/workspace/${encodeURIComponent(slug)}/archive`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived }),
  });
}

/** DELETE one of your workspaces — removes the data irreversibly. */
export async function deleteWorkspace(slug: string): Promise<{ slug: string; deleted: boolean }> {
  return getJson(`/api/workspace/${encodeURIComponent(slug)}`, { method: "DELETE" });
}
/** `published_url`: where the ACTIVE workspace was published (the token-free URL of its GitHub home),
 *  or null when it never was — a published workspace renders a link instead of the publish action. */
/** `active`: the slug occupying the seed slot (`<root>/<subject>`) — a storage detail, not a rank. Every
 *  workspace is equal-rank; `active_set` (from readActiveSet) is the source of truth for what's mounted. */
export interface AttachedWorkspaces { active: string | null; slots: Record<string, WorkspaceSlot>; published_url?: string | null }
export interface SwapResult { subject: string; active: string; repo: string | null; ref: string | null; swapped: boolean; cloned: boolean; parked: string | null; nested: boolean }

/** The subject's attachment view: which workspace is active + the parked ones available to swap back to. */
export async function readAttachedWorkspaces(): Promise<AttachedWorkspaces> {
  return getJson(`/api/workspace/attached`);
}

/** One member of the ADDITIVE active set (the mount stack the next agent turn mounts — WP-A2.1). The
 *  `primary` member is the private baseline (active by default; can be switched off via `baseline_hidden`). */
export interface ActiveMount { slug: string; repo: string | null; ref: string | null; role: string; path: string; write: boolean; primary: boolean; name?: string | null }
export interface ActiveSet { subject: string; active: ActiveMount[] }

/** The subject's ORDERED active set — the workspaces currently MOUNTED into the agent turn (vs the parked
 *  ones in `slots`, which are AVAILABLE to activate). The private baseline is first and always present. */
export async function readActiveSet(): Promise<ActiveSet> {
  return getJson(`/api/workspace/active`);
}

// ── sharing (Lane M/Lane A): create a shared workspace, mint/redeem invites ──────────────────────
export interface Membership { workspace_id: string; role: string; added_at?: string }
export interface InviteEmailDelivery { attempted: number; sent: string[]; failed: string[]; skipped: boolean }
export interface MintedInvite {
  id: string;
  token: string;
  role: string;
  workspace_id: string;
  expires_at: string;
  max_uses: number;
  mode: string;
  email_delivery?: InviteEmailDelivery;
}

/** CREATE a new shared workspace and make the caller its OWNER (the bootstrap that makes a workspace
 *  shareable). Returns the fresh workspace_id — invites can then be minted against it. */
export async function createSharedWorkspace(name: string): Promise<{ workspace_id: string; role: string; name: string }> {
  return getJson(`/api/workspace/shared/new`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
  });
}

/** The caller's SAVED reusable GitHub token — server-side only. `masked` is `••••abcd` (never the clear
 *  value); `set` says whether one is stored. Used as the fallback credential for every git op. */
export interface SavedGitToken { set: boolean; masked: string | null }

/** Read whether a reusable GitHub token is saved (masked preview only — the clear value never leaves the server). */
export async function getGitToken(): Promise<SavedGitToken> {
  return getJson(`/api/workspace/git-token`);
}

/** Save (non-empty) or CLEAR (empty/null) the caller's reusable GitHub token. Returns the masked state. */
export async function setGitToken(token: string | null): Promise<SavedGitToken> {
  return getJson(`/api/workspace/git-token`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: token ?? "" }),
  });
}

/** MINT a scoped invite for a shared workspace (owner/contributor). The token is returned ONCE. */
export async function mintInvite(opts: {
  workspace_id: string;
  workspace_name?: string;
  role?: string;
  mode?: string;
  expires_in_sec?: number;
  max_uses?: number;
  allowed_emails?: string[];
  notify_emails?: string[];
}): Promise<MintedInvite> {
  return getJson(`/api/workspace/invites`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspace_id: opts.workspace_id, role: opts.role ?? "contributor", mode: opts.mode ?? "open",
      expires_in_sec: opts.expires_in_sec ?? 604800, max_uses: opts.max_uses ?? 1,
      allowed_emails: opts.allowed_emails ?? null,
      ...(opts.workspace_name ? { workspace_name: opts.workspace_name } : {}),
      ...(opts.notify_emails && opts.notify_emails.length > 0 ? { notify_emails: opts.notify_emails } : {}),
    }),
  });
}

/** Send an already-minted workspace invite link to teammates by email (server verifies token). */
export async function sendWorkspaceInviteLinkByEmail(
  token: string,
  emails: string[],
): Promise<{ ok: boolean; email_delivery: InviteEmailDelivery }> {
  return getJson(`/api/workspace/invites/send-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, emails }),
  });
}

/** A read-only PREVIEW of an invite (the pre-join consent screen). `valid=false` ⇒ `reason` says why
 *  (revoked/expired/used_up). `shared_by` is the sharer's email when known, else their subject id. */
export interface InvitePreview {
  workspace_id: string; name: string; purpose: string; role: string; mode: string;
  expires_at?: number | null; shared_by?: string | null; valid: boolean; reason?: string | null;
}

/** PREVIEW an invite token → what workspace it is + the terms, WITHOUT joining. Works before login
 *  (the proxy's fallback service key reaches agent-api; the token itself is the capability). */
export async function previewInvite(token: string): Promise<InvitePreview> {
  return getJson(`/api/workspace/invites/preview?token=${encodeURIComponent(token)}`);
}

/** REDEEM an invite token (any logged-in user) → membership. Idempotent per user. */
export async function acceptInvite(token: string): Promise<{ workspace_id: string; role: string; already_member: boolean }> {
  return getJson(`/api/workspace/invites/accept`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
  });
}

/** The "workspaces shared with me" listing (the derived index — users.data.memberships[]). */
export async function listSharedMemberships(): Promise<Membership[]> {
  const data = await getJson<{ memberships?: Membership[] }>(`/api/workspace/shared`);
  return data.memberships ?? [];
}

/** Redeem an INDEPENDENT transcript share token (any logged-in user) → subscribe access to that
 *  meeting's live feed. Decoupled from workspaces. Used post-auth alongside acceptInvite for a bundle. */
export async function acceptTranscriptShare(token: string): Promise<{ meeting_id: number; ok: boolean }> {
  return getJson(`/api/transcripts/share/accept`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
  });
}

/** Mint a share for the selected meeting row. The token is returned once. */
export async function mintTranscriptShare(meetingId: string, opts: { mode?: string; allowed_emails?: string[]; expires_in_sec?: number }): Promise<{ id: string; token: string; mode: string; expires_at: string }> {
  if (!/^[1-9]\d*$/.test(meetingId)) throw new Error("A saved meeting ID is required to share this session.");
  return getJson(`/api/meetings/${meetingId}/share`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: opts.mode ?? "open", allowed_emails: opts.allowed_emails ?? [], expires_in_sec: opts.expires_in_sec ?? 86400 }),
  });
}

/** Make one of YOUR workspaces shareable (promote a private one to shared if needed) → returns the
 *  shareable workspace_id. Lets ANY workspace be shared after creation — no share-vs-not at create time. */
export async function shareEnableWorkspace(slug: string): Promise<{ workspace_id: string; promoted: boolean }> {
  return getJson(`/api/workspace/${encodeURIComponent(slug)}/share-enable`, { method: "POST" });
}

/** UN-SHARE a workspace (owner only) — move it back to your private store; other members lose access. */
export async function unshareWorkspace(workspaceId: string): Promise<{ slug: string }> {
  return getJson(`/api/workspace/${encodeURIComponent(workspaceId)}/unshare`, { method: "POST" });
}

/** Switch a shared workspace ON (mount) or OFF (hide) in your active set — membership is unchanged. */
export async function setSharedActive(workspace_id: string, active: boolean): Promise<{ workspace_id: string; active: boolean }> {
  return getJson(`/api/workspace/shared/${encodeURIComponent(workspace_id)}/active`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ active }),
  });
}

/** ADD a workspace to the active set WITHOUT parking the others (the additive counterpart of swap): the
 *  private baseline and any other active workspaces stay mounted. Pass `repo` to clone/restore a git repo,
 *  or `slug` to activate an already-parked slot. Idempotent — an already-active workspace is a no-op.
 *  `token` (optional) authenticates a PRIVATE repo's clone — used server-side only, never stored (P15). */
export async function activateWorkspace(opts: { repo?: string; ref?: string; slug?: string; token?: string }): Promise<{ subject: string; slug: string; changed: boolean; cloned: boolean; nested: boolean }> {
  return getJson(`/api/workspace/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo: opts.repo ?? null, ref: opts.ref ?? null, slug: opts.slug ?? null, token: opts.token ?? null }),
  });
}

/** CREATE a brand-new BLANK workspace (seeded from the template) at a fresh slug and ADD it to the active
 *  set — the additive-model "new workspace" action. NOT a swap: nothing is parked, rebuilt, or backed up;
 *  the private baseline and every other active workspace stay exactly as they were. `name` (optional) sets
 *  the new workspace's display label (default a unique "New workspace"). The new row appears CHECKED. */
export async function createWorkspace(name?: string): Promise<{ subject: string; slug: string; changed: boolean; added: boolean }> {
  return getJson(`/api/workspace/new`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name ?? null }),
  });
}

/** REMOVE a workspace from the active set (park it — never destroyed; the tree stays, ready to re-activate).
 *  The private baseline can be switched off too (server sets `baseline_hidden`; re-activate to switch back on).
 *  Idempotent — an already-off / not-active slug is a no-op. */
export async function deactivateWorkspace(slug: string): Promise<{ subject: string; slug: string; changed: boolean }> {
  return getJson(`/api/workspace/deactivate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug }),
  });
}

/** Attach a custom external git repo as the active workspace (swap). The current workspace is PARKED
 *  (kept, never destroyed) so it can be swapped back to. Omit `repo` to swap back to the seeded default.
 *  `fresh` (seed only) rebuilds the default from the template instead of restoring your parked seed —
 *  the displaced default is kept under a recoverable backup slot. `token` (optional) authenticates a
 *  PRIVATE repo's clone — used server-side for the clone only, never stored (P15). */
export async function swapWorkspace(repo?: string, ref?: string, token?: string, fresh?: boolean, slug?: string): Promise<SwapResult> {
  return getJson(`/api/workspace/swap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repo: repo ?? null, ref: ref ?? null, slug: slug ?? null, token: token ?? null, fresh: fresh ?? false }),
  });
}

export interface PublishResult { repo_url: string; pushed_ref: string; head_sha: string; created: boolean }

/** Publish the tina-born ACTIVE workspace to GitHub — the counterpart of attach: create the repo under
 *  the caller's account (private by default) and push the current branch's FULL history. `token` is the
 *  caller's PAT — used server-side for this one call (repo creation + push), NEVER stored (P15).
 *  Re-publish to the same repo is a plain push (fast-forward, or a clear error — never a force push):
 *  pass `remoteUrl` (the workspace's published home) to PUSH UPDATES there instead of creating a repo. */
export async function publishWorkspace(repoName: string, priv: boolean, token?: string, remoteUrl?: string, slug?: string): Promise<PublishResult> {
  return getJson(`/api/workspace/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // `slug` targets ANY workspace the caller can manage (own slot or shared membership); omitted = seed.
    body: JSON.stringify(remoteUrl ? { remote_url: remoteUrl, token, slug } : { repo_name: repoName, private: priv, token, slug }),
  });
}

/** Rename a workspace slot — a DISPLAY label only (the slug + parked tree are unchanged, so swap-back and
 *  repo re-attach keep matching). Pass an empty `name` to clear the label. Returns the updated view. */
export async function renameWorkspace(slug: string, name: string): Promise<AttachedWorkspaces> {
  return getJson(`/api/workspace/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug, name }),
  });
}

/** List a workspace's files. `slug` (Lane A) targets a SHARED workspace the caller is a member of;
 *  omitted → the caller's own (primary) workspace. */
export async function listWorkspaceTree(opts?: { hidden?: boolean; slug?: string }): Promise<string[]> {
  const params = new URLSearchParams();
  if (opts?.hidden) params.set("hidden", "1");
  if (opts?.slug) params.set("slug", opts.slug);
  const qs = params.toString();
  const data = await getJson<{ files?: string[] }>(`/api/workspace/tree${qs ? `?${qs}` : ""}`);
  return data.files ?? [];
}

/** Source-control state of a workspace. No `slug` → the caller's own primary; a `slug` → a SHARED
 *  workspace the caller is a member of (its commits carry author + kind for the activity feed). */
export async function readWorkspaceGit(opts?: { slug?: string }): Promise<GitState> {
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  const g = await getJson<GitState>(`/api/workspace/git${qs}`);
  // A 200 with the WRONG shape (an error/degraded body) is still a failure — throw loud rather than
  // hand the surface a malformed GitState (the GitSection crash). The surface shows it; never crashes.
  if (!g || !Array.isArray(g.changes) || !Array.isArray(g.commits)) {
    throw new ApiError(200, "malformed git state (missing changes/commits)", "/api/workspace/git");
  }
  return g;
}

// ── GitHub sync (any workspace with a home remote) — push · pull · ahead/behind status ────────────
/** The GitHub-sync state of a workspace: its home remote (origin for attached clones, tina-publish for
 *  published tina-born), the branch, and ahead/behind counts vs the last-fetched tracking ref. No token. */
export interface GitRemoteStatus { has_home: boolean; remote: string | null; url: string | null; branch: string | null; tracked: boolean; ahead: number; behind: number }
export async function gitRemoteStatus(opts?: { slug?: string }): Promise<GitRemoteStatus> {
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  return getJson<GitRemoteStatus>(`/api/workspace/git-remote-status${qs}`);
}

export interface PushSyncResult { remote: string; url: string; branch: string; head_sha: string }
/** PUSH a workspace's current branch to its GitHub home (fast-forward only, never force). `token` is the
 *  caller's PAT — used for this push only, never stored (P15). A diverged remote fails loud (pull first). */
export async function pushWorkspace(opts: { slug?: string; token?: string }): Promise<PushSyncResult> {
  return getJson(`/api/workspace/push`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug: opts.slug ?? null, token: opts.token }),
  });
}

export interface PullSyncResult { remote: string; url: string; branch: string; head_sha: string; updated: boolean; behind_before: number }
/** PULL a workspace from its GitHub home — fetch + fast-forward only. `token` (optional for public repos)
 *  is used for the fetch only, never stored (P15). A divergence is refused (no merge/rebase/force). */
export async function pullWorkspace(opts?: { slug?: string; token?: string }): Promise<PullSyncResult> {
  return getJson(`/api/workspace/pull`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug: opts?.slug ?? null, token: opts?.token ?? null }),
  });
}

// ── per-workspace purpose (travels when shared; feeds the agent's mount preamble) ─────────────────
/** Read a workspace's PURPOSE one-liner ("" when unset). `slug` omitted → the caller's primary. */
export async function readWorkspacePurpose(opts?: { slug?: string }): Promise<string> {
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  const data = await getJson<{ purpose?: string }>(`/api/workspace/purpose${qs}`);
  return data.purpose ?? "";
}
/** Set (or clear, with "") a workspace's PURPOSE. Returns the normalized purpose actually stored. */
export async function writeWorkspacePurpose(purpose: string, opts?: { slug?: string }): Promise<string> {
  const data = await getJson<{ purpose?: string }>(`/api/workspace/purpose`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug: opts?.slug ?? null, purpose }),
  });
  return data.purpose ?? "";
}

// ── participants (shared workspace membership) — list · role · remove · leave · invites ───────────
/** One member of a shared workspace (authoritative policy/members.json). `role` owner = the CREATOR;
 *  contributor = a read/write member (the single member rank). `subject` is the synthetic user id;
 *  `email` is their verified email when known (stamped at grant / on first manage-panel view) — the
 *  human label the roster prefers over the opaque subject. */
export interface WorkspaceMember { subject: string; role: string; email?: string; added_by?: string; added_at?: string }
export async function listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const data = await getJson<{ members?: WorkspaceMember[] }>(`/api/workspace/members?workspace_id=${encodeURIComponent(workspaceId)}`);
  return data.members ?? [];
}
/** Remove a member (owner only). */
export async function removeWorkspaceMember(workspaceId: string, memberSubject: string): Promise<{ ok: boolean }> {
  return getJson(`/api/workspace/members/${encodeURIComponent(memberSubject)}?workspace_id=${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
}
/** Flip a member's role (owner only) — contributor ↔ owner. */
export async function setWorkspaceMemberRole(workspaceId: string, memberSubject: string, role: string): Promise<WorkspaceMember> {
  return getJson(`/api/workspace/members/${encodeURIComponent(memberSubject)}/role?workspace_id=${encodeURIComponent(workspaceId)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role }),
  });
}
/** LEAVE a shared workspace — remove yourself (any role; a sole creator is refused, must unshare). */
export async function leaveWorkspace(workspaceId: string): Promise<{ ok: boolean; left: string }> {
  return getJson(`/api/workspace/${encodeURIComponent(workspaceId)}/leave`, { method: "POST" });
}
/** A live invite for a shared workspace (owner/contributor). Hashes are never surfaced. */
export interface WorkspaceInvite { id: string; role: string; mode: string; expires_at?: string; max_uses?: number; uses?: number; revoked?: boolean; allowed_emails?: string[] }
export async function listWorkspaceInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const data = await getJson<{ invites?: WorkspaceInvite[] }>(`/api/workspace/invites?workspace_id=${encodeURIComponent(workspaceId)}`);
  return data.invites ?? [];
}
/** Revoke an invite (owner/contributor). */
export async function revokeWorkspaceInvite(workspaceId: string, inviteId: string): Promise<{ ok: boolean }> {
  return getJson(`/api/workspace/invites/${encodeURIComponent(inviteId)}?workspace_id=${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
}

export interface GitDiff { sha: string; path?: string; diff: string; truncated?: boolean }
/** Unified diff of a single commit (optionally one file) — for highlighting exactly what changed.
 *  `slug` targets a shared workspace the caller is a member of; omitted → the caller's own primary. */
export async function readWorkspaceGitDiff(opts: { sha: string; slug?: string; path?: string }): Promise<GitDiff> {
  const qs = new URLSearchParams({ sha: opts.sha });
  if (opts.slug) qs.set("slug", opts.slug);
  if (opts.path) qs.set("path", opts.path);
  return getJson<GitDiff>(`/api/workspace/git/show?${qs.toString()}`);
}

// ── Markdown document CRUD, full-text search, and file uploads ───────────────────────────────────
export interface WorkspaceDocument {
  content: string;
  sha256: string;
  writable: boolean;
}

export async function readWorkspaceDocument(path: string, opts?: { slug?: string }): Promise<WorkspaceDocument> {
  const qs = new URLSearchParams({ path });
  if (opts?.slug) qs.set("slug", opts.slug);
  return getJson<WorkspaceDocument>(`/api/workspace/document?${qs.toString()}`);
}

export async function saveWorkspaceDocument(opts: {
  path: string;
  content: string;
  expected_sha256: string | null;
  slug?: string;
  commit?: boolean;
  commit_message?: string;
}): Promise<{ sha256: string; commit: string | null; commit_error: string | null }> {
  return getJson(`/api/workspace/document`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      content: opts.content,
      expected_sha256: opts.expected_sha256,
      slug: opts.slug ?? null,
      commit: opts.commit ?? false,
      commit_message: opts.commit_message?.trim() || "Review Markdown document",
    }),
  });
}

export interface DocumentMovePreview {
  path: string;
  destination: string;
  fingerprint: string;
  changes: Array<{ path: string; sha256: string; replacements: number; diff: string }>;
  warnings: string[];
}

export async function previewMoveWorkspaceDocument(opts: {
  path: string;
  destination: string;
  expected_sha256: string;
  slug?: string;
  update_links?: boolean;
}): Promise<DocumentMovePreview> {
  return getJson(`/api/workspace/document/move/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      destination: opts.destination,
      expected_sha256: opts.expected_sha256,
      slug: opts.slug ?? null,
      update_links: opts.update_links ?? true,
    }),
  });
}

export async function moveWorkspaceDocument(opts: {
  path: string;
  destination: string;
  expected_sha256: string;
  slug?: string;
  update_links?: boolean;
  expected_plan?: string | null;
}): Promise<{ path: string; updated_links?: number; updated_documents?: number; warnings?: string[] }> {
  return getJson(`/api/workspace/document/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      destination: opts.destination,
      expected_sha256: opts.expected_sha256,
      slug: opts.slug ?? null,
      update_links: opts.update_links ?? false,
      expected_plan: opts.expected_plan ?? null,
    }),
  });
}

export async function deleteWorkspaceDocument(opts: {
  path: string;
  expected_sha256: string;
  slug?: string;
}): Promise<{ deleted: string }> {
  return getJson(`/api/workspace/document/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      expected_sha256: opts.expected_sha256,
      slug: opts.slug ?? null,
    }),
  });
}

export interface WorkspaceOkfSummary {
  trust_tier: "human-reviewed" | "machine-confirmed" | "unverified";
  lifecycle_status: "draft" | "stable" | "deprecated" | "unknown";
  stale: boolean;
  stale_malformed?: boolean;
  stale_after?: string;
  superseded_by?: string;
  generated_by?: string;
  generated_at?: string;
  verified_before_last_change?: boolean;
}

export interface DocumentVerifyResult {
  path: string;
  content: string;
  sha256: string;
  okf: WorkspaceOkfSummary;
  log_updated?: boolean;
  commit: string | null;
  commit_error: string | null;
}

function assertDocumentVerifyResult(raw: unknown, endpoint: string): DocumentVerifyResult {
  const data = raw as Partial<DocumentVerifyResult> | null | undefined;
  if (!data || typeof data.content !== "string" || typeof data.sha256 !== "string" || !data.sha256) {
    throw new ApiError(200, "Malformed document response from server.", endpoint);
  }
  const okf = (data.okf && typeof data.okf === "object" ? data.okf : {
    trust_tier: "unverified",
    lifecycle_status: "stable",
    stale: false,
  }) as WorkspaceOkfSummary;
  return {
    path: typeof data.path === "string" ? data.path : "",
    content: data.content,
    sha256: data.sha256,
    okf,
    log_updated: Boolean(data.log_updated),
    commit: typeof data.commit === "string" ? data.commit : null,
    commit_error: typeof data.commit_error === "string" ? data.commit_error : null,
  };
}

export async function verifyWorkspaceDocument(opts: {
  path: string;
  expected_sha256: string;
  slug?: string;
  commit?: boolean;
  commit_message?: string;
  clear_stale_after?: boolean;
}): Promise<DocumentVerifyResult> {
  const cleanMsg = opts.commit_message?.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);
  const raw = await getJson<unknown>(`/api/workspace/document/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      expected_sha256: opts.expected_sha256,
      slug: opts.slug ?? null,
      commit: opts.commit ?? true,
      ...(cleanMsg ? { commit_message: cleanMsg } : {}),
      ...(opts.clear_stale_after ? { clear_stale_after: true } : {}),
    }),
  });
  return assertDocumentVerifyResult(raw, "/api/workspace/document/verify");
}

export async function supersedeWorkspaceDocument(opts: {
  path: string;
  expected_sha256: string;
  superseded_by?: string | null;
  slug?: string;
  commit?: boolean;
  commit_message?: string;
}): Promise<DocumentVerifyResult> {
  const cleanMsg = opts.commit_message?.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);
  const cleanTarget = opts.superseded_by?.replace(/[\x00-\x1f\x7f]+/g, "").trim() || null;
  const raw = await getJson<unknown>(`/api/workspace/document/supersede`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: opts.path,
      expected_sha256: opts.expected_sha256,
      superseded_by: cleanTarget,
      slug: opts.slug ?? null,
      commit: opts.commit ?? true,
      ...(cleanMsg ? { commit_message: cleanMsg } : {}),
    }),
  });
  return assertDocumentVerifyResult(raw, "/api/workspace/document/supersede");
}

export interface WorkspaceOkfStatusItem {
  path: string;
  trust_tier: "human-reviewed" | "machine-confirmed" | "unverified";
  lifecycle_status: "draft" | "stable" | "deprecated" | "unknown";
  stale: boolean;
  stale_malformed: boolean;
  contested?: boolean;
  raw_status?: string;
  verified_before_last_change: boolean;
  needs_review: boolean;
  superseded_by: string | null;
  title?: string | null;
  entity_type?: string;
  stale_after?: string | null;
  updated_at?: string | null;
  sources_count?: number;
  source_resources?: string[];
  verified_by?: string | null;
  generated_by?: string | null;
  tags?: string[];
  properties?: Record<string, string>;
}

export interface WorkspaceOkfStatus {
  bundle_version: string | null;
  needs_bundle_upgrade: boolean;
  writable: boolean;
  counts: {
    total_concepts: number;
    human_reviewed: number;
    machine_confirmed: number;
    needs_review: number;
    unverified: number;
    stale: number;
    contested?: number;
    deprecated: number;
    draft: number;
  };
  counts_by_type?: Record<string, number>;
  items: WorkspaceOkfStatusItem[];
  truncated: boolean;
}

export async function readWorkspaceOkfStatus(opts?: { slug?: string }): Promise<WorkspaceOkfStatus | null> {
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  const raw = await getJson<Partial<WorkspaceOkfStatus>>(`/api/workspace/okf/status${qs}`);
  if (!raw || !Array.isArray(raw.items)) return null;
  const countsByType: Record<string, number> = {};
  if (raw.counts_by_type && typeof raw.counts_by_type === "object" && !Array.isArray(raw.counts_by_type)) {
    for (const [k, v] of Object.entries(raw.counts_by_type)) {
      const n = Number(v);
      if (typeof k === "string" && k.trim() && Number.isFinite(n) && n >= 0) {
        countsByType[k.trim().toLowerCase()] = Math.floor(n);
      }
    }
  }
  return {
    bundle_version: typeof raw.bundle_version === "string" ? raw.bundle_version : null,
    needs_bundle_upgrade: Boolean(raw.needs_bundle_upgrade),
    writable: Boolean(raw.writable),
    counts: {
      total_concepts: Number(raw.counts?.total_concepts ?? raw.items.length),
      human_reviewed: Number(raw.counts?.human_reviewed ?? 0),
      machine_confirmed: Number(raw.counts?.machine_confirmed ?? 0),
      needs_review: Number(raw.counts?.needs_review ?? 0),
      unverified: Number(raw.counts?.unverified ?? 0),
      stale: Number(raw.counts?.stale ?? 0),
      contested: Number(raw.counts?.contested ?? 0),
      deprecated: Number(raw.counts?.deprecated ?? 0),
      draft: Number(raw.counts?.draft ?? 0),
    },
    counts_by_type: countsByType,
    items: raw.items,
    truncated: Boolean(raw.truncated),
  };
}

export interface OkfBundleUpgradeResult {
  upgraded: boolean;
  bundle_version: string;
  path: string;
  log_updated?: boolean;
  commit: string | null;
  commit_error: string | null;
}

export async function upgradeWorkspaceOkfBundle(opts?: {
  slug?: string;
  commit?: boolean;
}): Promise<OkfBundleUpgradeResult> {
  return getJson(`/api/workspace/okf/upgrade-bundle`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      slug: opts?.slug ?? null,
      commit: opts?.commit ?? true,
    }),
  });
}

export interface WorkspaceOkfValidationIssue {
  severity: "error" | "warning" | "info";
  code: string;
  path: string;
  message: string;
  fix_action: "upgrade_bundle" | "open_page" | "verify_page" | null;
}

export interface WorkspaceOkfValidationResult {
  ok: boolean;
  bundle_version: string | null;
  needs_bundle_upgrade: boolean;
  writable: boolean;
  files_checked: number;
  truncated: boolean;
  issues_truncated: boolean;
  summary: {
    errors: number;
    warnings: number;
    info: number;
  };
  issues: WorkspaceOkfValidationIssue[];
}

export async function validateWorkspaceOkfBundle(opts?: {
  slug?: string;
}): Promise<WorkspaceOkfValidationResult> {
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  const endpoint = `/api/workspace/okf/validate${qs}`;
  const raw = await getJson<Partial<WorkspaceOkfValidationResult> | null>(endpoint);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.issues)) {
    throw new ApiError(200, "Malformed OKF validation response from server.", endpoint);
  }
  const safeCount = (v: unknown, fallback = 0): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  const issues: WorkspaceOkfValidationIssue[] = [];
  for (const item of raw.issues) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<WorkspaceOkfValidationIssue>;
    if (typeof rec.path !== "string" || typeof rec.message !== "string") continue;
    const severity: WorkspaceOkfValidationIssue["severity"] =
      rec.severity === "error" || rec.severity === "warning" || rec.severity === "info"
        ? rec.severity
        : "info";
    const fixAction: WorkspaceOkfValidationIssue["fix_action"] =
      rec.fix_action === "upgrade_bundle" || rec.fix_action === "open_page" || rec.fix_action === "verify_page"
        ? rec.fix_action
        : null;
    issues.push({
      severity,
      code: typeof rec.code === "string" ? rec.code : "unknown",
      path: rec.path,
      message: rec.message,
      fix_action: fixAction,
    });
  }
  const errors = safeCount(raw.summary?.errors, issues.filter((i) => i.severity === "error").length);
  const warnings = safeCount(raw.summary?.warnings, issues.filter((i) => i.severity === "warning").length);
  const info = safeCount(raw.summary?.info, issues.filter((i) => i.severity === "info").length);
  const truncated = Boolean(raw.truncated);
  return {
    ok: Boolean(raw.ok) && errors === 0 && !truncated,
    bundle_version: typeof raw.bundle_version === "string" ? raw.bundle_version : null,
    needs_bundle_upgrade: Boolean(raw.needs_bundle_upgrade),
    writable: Boolean(raw.writable),
    files_checked: safeCount(raw.files_checked, 0),
    truncated,
    issues_truncated: Boolean(raw.issues_truncated),
    summary: { errors, warnings, info },
    issues,
  };
}

const ZIP_EXPORT_MIME_RE = /^application\/(?:zip|x-zip-compressed|octet-stream)(?:\s*;|$)/i;

function sanitizeZipDownloadFilename(rawName: string, fallbackSlug: string): string {
  const fallback = `tina-okf-${fallbackSlug}.zip`;
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\:*?"<>|]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return /\.zip$/i.test(cleaned) ? cleaned : `${cleaned}.zip`;
}

function parseZipFilename(dispo: string, fallbackSlug: string): string {
  const starMatch = dispo.match(/(?:^|[;\s])filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;\r\n]+)/);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
      return sanitizeZipDownloadFilename(decoded, fallbackSlug);
    } catch {
      /* malformed percent-encoding falls through to plain filename= or fallback */
    }
  }
  const plainMatch = dispo.match(/(?:^|[;\s])filename\s*=\s*(?:"([^"\r\n]+)"|([^;\r\n]+))/i);
  const rawName = (plainMatch?.[1] ?? plainMatch?.[2] ?? "").trim();
  return sanitizeZipDownloadFilename(rawName, fallbackSlug);
}

export interface OkfBundleExportResult {
  blob: Blob;
  filename: string;
  count: number;
  truncated: boolean;
}

export async function exportWorkspaceOkfZip(opts?: {
  slug?: string;
  scope?: "kg" | "all";
}): Promise<OkfBundleExportResult> {
  const qs = new URLSearchParams();
  if (opts?.slug) qs.set("slug", opts.slug);
  if (opts?.scope) qs.set("scope", opts.scope);
  const endpoint = `/api/workspace/okf/export${qs.toString() ? `?${qs.toString()}` : ""}`;
  const usage = (status: number, ok: boolean) =>
    track("api_request", { endpoint: endpointLabel(endpoint), method: "GET", status, ok });
  let r: Response;
  try {
    r = await fetch(endpoint, { method: "GET", cache: "no-store" });
  } catch (e) {
    usage(0, false);
    throw new ApiError(0, e instanceof Error ? e.message : "network error", endpoint);
  }
  usage(r.status, r.ok);
  if (!r.ok) throw await readApiFailure(r, endpoint);
  const contentType = (r.headers.get("Content-Type") || "").trim();
  if (!ZIP_EXPORT_MIME_RE.test(contentType)) {
    throw new ApiError(200, "Unexpected response format when exporting OKF bundle.", endpoint);
  }
  const buf = await r.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ApiError(200, "Exported archive is empty or not a valid ZIP file.", endpoint);
  }
  const blob = new Blob([buf], { type: "application/zip" });
  const dispo = r.headers.get("Content-Disposition") || "";
  const fallbackSlug =
    (opts?.slug || "personal").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "personal";
  const filename = parseZipFilename(dispo, fallbackSlug);
  const rawCountHeader = r.headers.get("X-OKF-Export-Count");
  const rawCount = rawCountHeader !== null && rawCountHeader.trim() !== "" ? Number(rawCountHeader) : 0;
  const count = Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : 0;
  const truncated = (r.headers.get("X-OKF-Export-Truncated") || "").toLowerCase() === "true";
  return { blob, filename, count, truncated };
}

export interface OkfBundleImportResult {
  imported: string[];
  overwritten: string[];
  skipped_existing: string[];
  skipped_invalid: Array<{ path: string; reason: string }>;
  skipped_other: number;
  total_imported: number;
  mode: "merge" | "overwrite";
  log_updated: boolean;
  commit: string | null;
  commit_error: string | null;
}

export async function importWorkspaceOkfZip(opts: {
  file: File;
  slug?: string;
  mode?: "merge" | "overwrite";
  commit?: boolean;
}): Promise<OkfBundleImportResult> {
  const qs = new URLSearchParams();
  if (opts.slug) qs.set("slug", opts.slug);
  if (opts.mode) qs.set("mode", opts.mode);
  if (opts.commit === false) qs.set("commit", "false");
  const endpoint = `/api/workspace/okf/import${qs.toString() ? `?${qs.toString()}` : ""}`;
  const form = new FormData();
  form.append("file", opts.file);
  const raw = await getJson<Partial<OkfBundleImportResult> | null>(endpoint, {
    method: "POST",
    body: form,
  });
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.imported) || !Array.isArray(raw.overwritten)) {
    throw new ApiError(200, "Malformed OKF import response from server.", endpoint);
  }
  const safeStrList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const imported = safeStrList(raw.imported);
  const overwritten = safeStrList(raw.overwritten);
  const skippedExisting = safeStrList(raw.skipped_existing);
  const skippedInvalid = Array.isArray(raw.skipped_invalid)
    ? raw.skipped_invalid
        .filter((item): item is { path: string; reason: string } =>
          Boolean(item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string"),
        )
        .map((item) => ({
          path: item.path,
          reason: typeof item.reason === "string" ? item.reason : "Invalid file",
        }))
    : [];
  const safeCount = (v: unknown, fallback: number): number => {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  return {
    imported,
    overwritten,
    skipped_existing: skippedExisting,
    skipped_invalid: skippedInvalid,
    skipped_other: safeCount(raw.skipped_other, 0),
    total_imported: safeCount(raw.total_imported, imported.length + overwritten.length),
    mode: raw.mode === "overwrite" ? "overwrite" : "merge",
    log_updated: Boolean(raw.log_updated),
    commit: typeof raw.commit === "string" ? raw.commit : null,
    commit_error: typeof raw.commit_error === "string" ? raw.commit_error : null,
  };
}

export async function syncMeetingTasksToWorkspace(opts?: {
  slug?: string;
}): Promise<{ synced: number; meetings_checked: number; created_paths: string[] }> {
  return getJson(`/api/workspace/tasks/sync-meetings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      slug: opts?.slug ?? null,
    }),
  });
}

export async function syncSelectedMeetingTasks(
  meetingId: number | string,
  opts: { actionItemIds: string[]; slug?: string | null },
): Promise<{
  meeting_id: number;
  workspace: string;
  synced: number;
  created_paths: string[];
  created_ids?: string[];
  skipped: number;
}> {
  const cleanId = encodeURIComponent(String(meetingId).trim());
  return getJson(`/api/workspace/meetings/${cleanId}/sync-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action_item_ids: opts.actionItemIds,
      ...(opts.slug ? { slug: opts.slug } : {}),
    }),
  });
}

export interface WorkspaceSearchHit {
  path: string;
  line: number;
  text: string;
}

export async function searchWorkspaceContent(
  q: string,
  opts?: { slug?: string },
): Promise<{ hits: WorkspaceSearchHit[]; bounded: boolean }> {
  const qs = new URLSearchParams({ q });
  if (opts?.slug) qs.set("slug", opts.slug);
  return getJson(`/api/workspace/search?${qs.toString()}`);
}

export async function uploadWorkspaceFiles(
  files: File[],
  opts?: { slug?: string },
): Promise<{ files: Array<{ name: string; path: string }> }> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", file);
  }
  const qs = opts?.slug ? `?slug=${encodeURIComponent(opts.slug)}` : "";
  return getJson(`/api/workspace/upload${qs}`, {
    method: "POST",
    body: form,
  });
}

// ── Strands Memory Inbox → OKF v0.3 Bridge Client ───────────────────────────

export interface WorkspaceMemoryTopic {
  topic: string;
  title: string;
  bullets: string[];
  bullet_count: number;
  updated_at: string | null;
  private_only: boolean;
  source_uri: string;
}

export interface WorkspaceMemoryList {
  available: boolean;
  store_scope: string;
  total_topics: number;
  total_bullets: number;
  topics: WorkspaceMemoryTopic[];
  truncated: boolean;
}

export interface MemoryPromoteRequest {
  topic: string;
  slug?: string | null;
  path?: string | null;
  title?: string | null;
  concept_type?: string;
  fact_filter?: string | null;
  bullets?: string[] | null;
  stale_after_days?: number;
  archive_from_memory?: boolean;
  commit?: boolean;
}

export interface MemoryPromoteResult {
  promoted: boolean;
  workspace: string;
  path: string;
  title: string;
  concept_type: string;
  trust_tier: "unverified";
  lifecycle_status: "draft";
  stale_after: string;
  bullets_promoted: number;
  archived_from_memory: boolean;
  archive_error: string | null;
  remaining_bullets: number;
  log_updated: boolean;
  commit: string | null;
  commit_error: string | null;
}

export interface MemoryDeleteResult {
  topic: string;
  deleted_topic: boolean;
  removed_bullets: number;
  remaining_bullets: number;
}

export async function listWorkspaceMemory(): Promise<WorkspaceMemoryList> {
  const endpoint = "/api/workspace/okf/memory";
  const raw = await getJson<Partial<WorkspaceMemoryList> | null>(endpoint);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.topics)) {
    return {
      available: false,
      store_scope: "none",
      total_topics: 0,
      total_bullets: 0,
      topics: [],
      truncated: false,
    };
  }
  const topics: WorkspaceMemoryTopic[] = [];
  for (const item of raw.topics) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<WorkspaceMemoryTopic>;
    if (typeof rec.topic !== "string" || !rec.topic.trim()) continue;
    const bullets = Array.isArray(rec.bullets)
      ? rec.bullets.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
      : [];
    topics.push({
      topic: rec.topic.trim(),
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : rec.topic.trim(),
      bullets,
      bullet_count: Number.isFinite(Number(rec.bullet_count)) ? Math.max(0, Math.floor(Number(rec.bullet_count))) : bullets.length,
      updated_at: typeof rec.updated_at === "string" ? rec.updated_at : null,
      private_only: Boolean(rec.private_only),
      source_uri: typeof rec.source_uri === "string" ? rec.source_uri : `tina-memory://workspace-memory/${rec.topic.trim()}.md`,
    });
  }
  const totalBullets = Number.isFinite(Number(raw.total_bullets))
    ? Math.max(0, Math.floor(Number(raw.total_bullets)))
    : topics.reduce((sum, t) => sum + t.bullet_count, 0);
  return {
    available: Boolean(raw.available ?? true),
    store_scope: typeof raw.store_scope === "string" ? raw.store_scope : "none",
    total_topics: topics.length,
    total_bullets: totalBullets,
    topics,
    truncated: Boolean(raw.truncated),
  };
}

export async function promoteWorkspaceMemory(req: MemoryPromoteRequest): Promise<MemoryPromoteResult> {
  const endpoint = "/api/workspace/okf/memory-promote";
  const payload: Record<string, unknown> = {
    topic: req.topic.trim(),
    stale_after_days: req.stale_after_days ?? 90,
    archive_from_memory: req.archive_from_memory ?? false,
    commit: req.commit ?? true,
  };
  if (req.slug) payload.slug = req.slug;
  if (req.path && req.path.trim()) payload.path = req.path.trim();
  if (req.title && req.title.trim()) payload.title = req.title.trim();
  if (req.concept_type && req.concept_type.trim()) payload.concept_type = req.concept_type.trim().toLowerCase();
  if (req.fact_filter && req.fact_filter.trim()) payload.fact_filter = req.fact_filter.trim();
  if (Array.isArray(req.bullets)) payload.bullets = req.bullets;
  const raw = await getJson<Partial<MemoryPromoteResult> | null>(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!raw || typeof raw !== "object" || raw.promoted !== true || typeof raw.path !== "string" || !raw.path.trim()) {
    throw new ApiError(200, "Malformed memory promotion response from server.", endpoint);
  }
  return {
    promoted: true,
    workspace: typeof raw.workspace === "string" ? raw.workspace : "personal",
    path: raw.path.trim(),
    title: typeof raw.title === "string" ? raw.title : raw.path.trim(),
    concept_type: typeof raw.concept_type === "string" ? raw.concept_type : "concept",
    trust_tier: "unverified",
    lifecycle_status: "draft",
    stale_after: typeof raw.stale_after === "string" ? raw.stale_after : "",
    bullets_promoted: Number.isFinite(Number(raw.bullets_promoted)) ? Math.max(0, Math.floor(Number(raw.bullets_promoted))) : 0,
    archived_from_memory: Boolean(raw.archived_from_memory),
    archive_error: typeof raw.archive_error === "string" ? raw.archive_error : null,
    remaining_bullets: Number.isFinite(Number(raw.remaining_bullets)) ? Math.max(0, Math.floor(Number(raw.remaining_bullets))) : 0,
    log_updated: Boolean(raw.log_updated),
    commit: typeof raw.commit === "string" ? raw.commit : null,
    commit_error: typeof raw.commit_error === "string" ? raw.commit_error : null,
  };
}

export async function deleteWorkspaceMemory(req: {
  topic: string;
  bullets?: string[] | null;
}): Promise<MemoryDeleteResult> {
  const endpoint = "/api/workspace/okf/memory-delete";
  const payload: Record<string, unknown> = {
    topic: req.topic.trim(),
  };
  if (req.bullets !== undefined) payload.bullets = req.bullets;
  const raw = await getJson<Partial<MemoryDeleteResult> | null>(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!raw || typeof raw !== "object" || typeof raw.topic !== "string" || typeof raw.deleted_topic !== "boolean") {
    throw new ApiError(200, "Malformed memory deletion response from server.", endpoint);
  }
  return {
    topic: raw.topic,
    deleted_topic: raw.deleted_topic,
    removed_bullets: Number.isFinite(Number(raw.removed_bullets)) ? Math.max(0, Math.floor(Number(raw.removed_bullets))) : 0,
    remaining_bullets: Number.isFinite(Number(raw.remaining_bullets)) ? Math.max(0, Math.floor(Number(raw.remaining_bullets))) : 0,
  };
}
