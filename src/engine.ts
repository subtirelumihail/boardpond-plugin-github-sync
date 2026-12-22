/**
 * Two-way sync of one Boardpond project with one GitHub repo.
 *
 * Every run: board.json → labels → milestones (epics) → pull issues → push stories → board.json → notes.
 * Everything is merged three-way against `base` (what both sides agreed on at the last sync), so changes
 * made on either side survive; when both sides changed the same field, the most recent edit wins.
 *
 * Story numbers ARE issue numbers. GitHub hands them out, so two people can never create the same number:
 * a story created offline gets a temporary number that is replaced by its issue number on the first sync.
 */
import type { AppData, Attachment, Column, Epic, Label, Note, PluginContext, Project, Story } from '../types/boardpond';
import { bytesToBase64, GitHub, GitHubError, gitBlobSha, parentFromIssue, utf8ToBase64, type GhIssue, type GhLabel, type GqlError } from './github';
import { mergeMap, mergeText, pick, same, type Side } from './merge';
import {
  fromGitHubLinks,
  toGitHubLinks,
  type RefKind,
  attachmentKey,
  attachmentPath,
  DATA_DIR,
  isDeletedLabel,
  LEGACY_DATA_DIR,
  repoPaths,
  issueBody,
  parseAttachmentKey,
  boardText,
  CANON_FIELDS,
  DELETED_LABEL,
  excerpt,
  issueLabels,
  issueState,
  labelNames,
  MANAGED_COLORS,
  noteText,
  normBody,
  parseBoard,
  parseNote,
  remoteCanon,
  slugify,
  sortLabels,
  statusLabel,
  type BoardFile,
  type Canon,
} from './model';

export interface IssueBase {
  canon: Canon;
  /** GitHub's internal id. */
  id: number;
  /** GraphQL id (batched writes). Filled in on the next sync for links made before it was stored. */
  nodeId?: string;
  /** 'open', 'closed:completed' or 'closed:not_planned', as last seen or set. */
  state?: IssueStateKey;
  /** References in the body that had no GitHub link yet when it was sent (sent again once they do). */
  unresolved?: number;
  updatedAt: string;
  url: string;
}

/** One mutation in a batched GraphQL request. */
interface GqlOp {
  field: string;
  inputType: string;
  input: Record<string, unknown>;
  select: string;
  done: (result: Record<string, any>) => void;
  fail: (error: GqlError) => void;
}

interface FileChanges {
  additions: { path: string; text?: string; bytes?: Uint8Array; apply: (sha: string) => void }[];
  deletions: { path: string; apply: () => void }[];
}

export type IssueStateKey = 'open' | 'closed:completed' | 'closed:not_planned';

const stateKey = (st: { state: 'open' | 'closed'; state_reason?: string }): IssueStateKey =>
  st.state === 'open' ? 'open' : st.state_reason === 'not_planned' ? 'closed:not_planned' : 'closed:completed';

/** Bigger attachments stay on this computer (they'd make the sync request too big). */
export const MAX_SYNCED_ATTACHMENT = 25 * 1024 * 1024;
const syncable = (a: Attachment) => !(a.size > MAX_SYNCED_ATTACHMENT);
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', zip: 'application/zip', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg' };
const mimeOf = (name: string) => MIME[(/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase()] ?? '';

/** How many `#pb:` references are left in Markdown (ones with no GitHub link). */
const unresolvedRefs = (md: string) => (md.match(/\]\(#pb:/g) ?? []).length;

const stateKeyOf = (i: { state: string; state_reason?: string | null }): IssueStateKey =>
  i.state === 'open' ? 'open' : i.state_reason === 'not_planned' ? 'closed:not_planned' : 'closed:completed';

export interface MilestoneBase {
  number: number;
  title: string;
  description: string;
  due: string | null;
}

export interface NoteBase {
  path: string;
  sha: string;
  title: string;
  pinned: boolean;
  /** Markdown as it is in the repo. */
  text: string;
  /** Markdown of the note as the app renders it after we stored it (to tell real local edits from formatting noise). */
  localText: string;
}

export interface Link {
  projectId: string;
  repo: string;
  repoUrl: string;
  /** Issues that existed before connecting: bring in all, only open ones, or none. */
  importMode: 'all' | 'open' | 'none';
  linkedAt: string;
  issues: Record<string, IssueBase>;
  storyIssue: Record<string, number>;
  tombstones: number[];
  milestones: Record<string, MilestoneBase>;
  labels: Record<string, { name: string; color: string }>;
  columnLabels: Record<string, string>;
  notes: Record<string, NoteBase>;
  board: BoardFile | null;
  boardSha: string | null;
  since: string | null;
  lastSync: number | null;
  error: string | null;
  /** Things worth telling the user about the last runs (renumbered stories, conflict copies…). */
  notices: string[];
  /** No push access to the repo: only bring changes in. */
  readOnly?: boolean;
  /**
   * The project's key on GitHub when it differs here only because this computer already has a project
   * with that key (e.g. "WEB" is shown as "WEB2"). It is what we keep writing to board.json.
   */
  sharedKey?: string;
  /**
   * Issues being created, by story id. If the connection drops after GitHub created the issue but before we
   * heard back, the next pull finds the issue and adopts it instead of importing it as a duplicate.
   */
  pending?: Record<string, { title: string; at: string; got?: number }>;
  /** Branch the files are committed to (the repo's default branch). */
  branch?: string;
  /** GraphQL id of the repository. */
  repoNodeId?: string;
  /** The repo folder for our files: `.boardpond`, or `.projectboard` in repos set up before the rename. */
  root?: string;
  /** Attachment files in the repo, by attachment id → path. */
  files?: Record<string, string>;
  /** Attachments listed on GitHub whose file couldn't be downloaded yet (retried each sync). */
  missing?: string[];
}

export function newLink(projectId: string, repo: string, repoUrl: string, importMode: Link['importMode']): Link {
  return {
    projectId,
    repo,
    repoUrl,
    importMode,
    linkedAt: new Date().toISOString(),
    issues: {},
    storyIssue: {},
    tombstones: [],
    milestones: {},
    labels: {},
    columnLabels: {},
    notes: {},
    board: null,
    boardSha: null,
    since: null,
    lastSync: null,
    error: null,
    notices: [],
  };
}

export interface RunStats {
  pulled: number;
  pushed: number;
  created: number;
  notes: number;
}

const uid = () => crypto.randomUUID();
const now = () => Date.now();

/** Local changes waiting to be sent, by kind. */
export interface Pending {
  stories: number;
  epics: number;
  labels: number;
  notes: number;
  board: number;
}

export const pendingTotal = (p: Pending) => p.stories + p.epics + p.labels + p.notes + p.board;

export class LinkSync {
  private repoLabels = new Map<string, GhLabel>();
  /** GraphQL ids of milestones, by number. */
  private milestoneNodes = new Map<number, string>();
  /** The commit the files were read at (the commit we build on). */
  private head: string | null = null;
  /** Where our files are in the repo. */
  private get paths() {
    return repoPaths(this.link.root ?? DATA_DIR);
  }

  /**
   * Which folder this repo uses, decided once per link: links made before the rename to Boardpond, and repos
   * that already have `.projectboard/board.json`, keep `.projectboard`. Everything else gets `.boardpond`.
   */
  private async detectRoot() {
    if (this.link.root) return;
    if (this.link.boardSha || this.link.board) {
      this.link.root = LEGACY_DATA_DIR;
      return;
    }
    const has = async (root: string) => !!(await this.gh.readFile(this.link.repo, repoPaths(root).board));
    this.link.root = !(await has(DATA_DIR)) && (await has(LEGACY_DATA_DIR)) ? LEGACY_DATA_DIR : DATA_DIR;
  }

  /** Attachment files to download (teammates' new attachments). */
  private toFetch = new Set<string>();
  private stats: RunStats = { pulled: 0, pushed: 0, created: 0, notes: 0 };

  constructor(
    private ctx: PluginContext,
    private gh: GitHub,
    private link: Link,
    private persist: () => Promise<void>,
    /** Our GitHub login, to recognise issues this computer created. */
    private me: string | null = null,
  ) {
    // Links made before attachments were synced: their issues had none.
    for (const b of Object.values(link.issues)) b.canon.attachments ??= [];
  }

  /* --------------------------------- store ---------------------------------- */

  private get data(): AppData {
    return this.ctx.app.store.getState().data;
  }
  private project(): Project {
    const p = this.data.projects.find((x) => x.id === this.link.projectId);
    if (!p) throw new Error('The project was deleted in Boardpond. Disconnect it here.');
    return p;
  }
  private mutate(fn: (d: AppData) => AppData) {
    this.ctx.app.store.setState((s) => ({ data: fn(s.data) }));
  }
  private stories(): Story[] {
    return this.data.stories.filter((s) => s.projectId === this.link.projectId);
  }
  private patchStory(id: string, patch: Partial<Story>) {
    this.mutate((d) => ({ ...d, stories: d.stories.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
  }
  private patchProject(patch: Partial<Project>) {
    this.mutate((d) => ({ ...d, projects: d.projects.map((p) => (p.id === this.link.projectId ? { ...p, ...patch, updatedAt: now() } : p)) }));
  }
  private notice(msg: string) {
    this.link.notices = [msg, ...this.link.notices].slice(0, 20);
  }

  /* ----------------------------------- run ---------------------------------- */

  async run(): Promise<RunStats> {
    this.project(); // fail early if it's gone
    if (!this.ctx.markdown) throw new Error('This plugin needs a newer Boardpond. Update the app.');
    await this.repoInfo();
    await this.detectRoot();
    this.head = await this.gh.head(this.link.repo, this.link.branch!);
    // Bring everything in (reads only)…
    await this.pullBoard();
    await this.syncLabels();
    await this.syncMilestones();
    await this.pullIssues();
    await this.fetchAttachments();
    await this.pullNotes();
    // …then send everything: one GraphQL request for the issues, one commit for the files.
    await this.push();
    this.link.lastSync = now();
    this.link.error = null;
    await this.persist();
    return this.stats;
  }

  /** The repo's GraphQL id and default branch (asked once, then remembered). */
  private async repoInfo() {
    if (this.link.branch && this.link.repoNodeId) return;
    const r = await this.gh.repo(this.link.repo);
    this.link.branch = r.default_branch || 'main';
    if (r.node_id) this.link.repoNodeId = r.node_id;
  }

  private baseOf(i: GhIssue, canon: Canon): IssueBase {
    return { canon, id: i.id, nodeId: i.node_id, state: stateKeyOf(i), updatedAt: i.updated_at, url: i.html_url };
  }

  /* ------------------------------ what's waiting ------------------------------ */

  /**
   * Changes made here that the next sync would send, by kind. No network: compares the app with what was last
   * synced, exactly as the push steps do, so it drops to zero after a sync. Read-only links send nothing.
   */
  pending(): Pending {
    const out: Pending = { stories: 0, epics: 0, labels: 0, notes: 0, board: 0 };
    if (this.link.readOnly || !this.data.projects.some((p) => p.id === this.link.projectId)) return out;
    const p = this.project();
    // Labels
    for (const l of p.labels) {
      const prev = this.link.labels[l.id];
      if (!prev || prev.name !== l.name || prev.color !== l.color) out.labels++;
    }
    for (const id of Object.keys(this.link.labels)) if (!p.labels.some((l) => l.id === id)) out.labels++;
    // Epics ↔ milestones
    const epics = this.data.epics.filter((e) => e.projectId === p.id);
    for (const e of epics) {
      const base = this.link.milestones[e.id];
      if (!base || !same(this.epicRecord(e), { title: base.title, description: base.description, due: base.due })) out.epics++;
    }
    for (const eid of Object.keys(this.link.milestones)) if (!this.data.epics.some((e) => e.id === eid)) out.epics++;
    // Stories ↔ issues
    const stories = this.stories();
    for (const st of stories) {
      const n = this.link.storyIssue[st.id];
      const base = n ? this.link.issues[n] : undefined;
      if (!base) out.stories++;
      else {
        const L = this.localCanon(st);
        const want = stateKey(issueState(L, p.columns.find((c) => c.id === L.column)));
        if (!same(L, base.canon) || (base.state && base.state !== want) || this.relink(L, base)) out.stories++;
      }
    }
    const ids = new Set(stories.map((x) => x.id));
    for (const sid of Object.keys(this.link.storyIssue)) if (!ids.has(sid)) out.stories++;
    // board.json
    if (!this.link.boardSha || !this.link.board || !same(this.localBoard(), this.link.board)) out.board = 1;
    // Notes
    const notes = this.data.notes.filter((n) => n.projectId === p.id);
    for (const n of notes) {
      const base = this.link.notes[n.id];
      if (!base || this.noteMarkdown(n) !== base.localText || n.title !== base.title || n.pinned !== base.pinned) out.notes++;
    }
    for (const id of Object.keys(this.link.notes)) if (!notes.some((n) => n.id === id)) out.notes++;
    return out;
  }

  /**
   * How many things changed on GitHub since the last sync. Only reads, and only with cached requests (an
   * unchanged answer is a free "304 Not Modified"), so it can run in the background. Applies nothing.
   */
  async checkRemote(): Promise<number> {
    await this.detectRoot();
    const repo = this.link.repo;
    let count = 0;
    // Issues
    const issues = await this.gh.issuesSince(repo, this.link.since);
    for (const i of issues) {
      if (this.link.tombstones.includes(i.number)) continue;
      const base = this.link.issues[String(i.number)];
      if (!base) {
        const orphan = Object.values(this.link.pending ?? {}).some((x) => x.title === i.title);
        if (orphan || this.importable(i) || labelNames(i).some(isDeletedLabel)) count++;
        continue;
      }
      // Compare what the board would show (a new comment bumps updated_at but changes nothing here).
      const known = parentFromIssue(i, repo);
      if (!same(this.remoteCanon(i, known === undefined ? base.canon.parent : known), base.canon)) count++;
    }
    // Milestones
    const ms = await this.gh.milestones(repo);
    const bases = new Map(Object.values(this.link.milestones).map((m) => [m.number, m]));
    for (const m of ms) {
      const b = bases.get(m.number);
      const R = { title: m.title, description: this.fromGitHub(normBody(m.description)), due: m.due_on ? m.due_on.slice(0, 10) : null };
      if (!b || !same(R, { title: b.title, description: b.description, due: b.due })) count++;
    }
    const numbers = new Set(ms.map((m) => m.number));
    for (const b of bases.values()) if (!numbers.has(b.number)) count++;
    // board.json
    const board = await this.gh.readFile(repo, this.paths.board);
    if (board && board.sha !== this.link.boardSha) count++;
    // Notes
    const files = (await this.gh.listDir(repo, this.paths.notes)).filter((f) => f.name.endsWith('.md'));
    const byPath = new Map(Object.values(this.link.notes).map((b) => [b.path, b]));
    for (const f of files) if (byPath.get(f.path)?.sha !== f.sha) count++;
    const paths = new Set(files.map((f) => f.path));
    for (const b of byPath.values()) if (!paths.has(b.path)) count++;
    return count;
  }

  /* ------------------------------- board.json -------------------------------- */

  private localBoard(): BoardFile {
    const p = this.project();
    const order: Record<string, number> = {};
    const due: Record<string, string> = {};
    for (const s of this.stories()) {
      const n = this.link.storyIssue[s.id];
      if (n) order[n] = s.order;
      if (n && s.dueDate) due[n] = s.dueDate;
    }
    const epics: BoardFile['epics'] = {};
    for (const e of this.data.epics.filter((x) => x.projectId === p.id)) {
      const m = this.link.milestones[e.id];
      if (m) epics[m.number] = { color: e.color, startDate: e.startDate };
    }
    return {
      format: this.paths.root === LEGACY_DATA_DIR ? 'projectboard-board' : 'boardpond-board',
      version: 1,
      project: { name: p.name, key: this.link.sharedKey && this.link.sharedKey !== p.key ? this.link.sharedKey : p.key, color: p.color },
      columns: p.columns.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      order,
      due,
      epics,
      labels: Object.fromEntries(p.labels.map((l) => [l.id, { name: l.name, color: l.color }])),
    };
  }

  private async pullBoard() {
    const file = await this.gh.readFile(this.link.repo, this.paths.board, this.head ?? undefined);
    if (!file) return; // created on the first push
    if (file.sha === this.link.boardSha) return;
    const remote = parseBoard(file.text);
    if (!remote) {
      this.notice(`${this.paths.board} in the repo is not valid; it will be rewritten.`);
      this.link.boardSha = file.sha;
      return;
    }
    const base = this.link.board ?? undefined;
    const local = this.localBoard();
    const prefer: Side = 'remote';
    const merged: BoardFile = {
      ...local,
      project: pick(base?.project, local.project, remote.project, prefer).value,
      columns: pick(base?.columns, local.columns, remote.columns, prefer).value,
      order: mergeMap(base?.order, local.order, remote.order, prefer),
      due: mergeMap(base?.due, local.due, remote.due, prefer),
      epics: mergeMap(base?.epics, local.epics, remote.epics, prefer),
      labels: mergeMap(base?.labels, local.labels, remote.labels, prefer),
    };
    this.applyBoard(merged, local);
    this.link.board = remote;
    this.link.boardSha = file.sha;
  }

  private applyBoard(b: BoardFile, local: BoardFile) {
    const p = this.project();
    // Project name / key / colour (a key already used by another local project is left alone).
    const keyTaken = this.data.projects.some((x) => x.id !== p.id && x.key === b.project.key);
    const proj: Partial<Project> = {};
    if (b.project.name !== p.name) proj.name = b.project.name;
    if (b.project.color !== p.color) proj.color = b.project.color;
    if (b.project.key !== p.key && /^[A-Z][A-Z0-9]{0,9}$/.test(b.project.key)) {
      if (keyTaken) this.link.sharedKey = b.project.key; // keep ours, but don't spread it
      else {
        proj.key = b.project.key;
        delete this.link.sharedKey;
      }
    } else if (b.project.key === p.key) delete this.link.sharedKey;
    // Columns: same ids everywhere; stories in a column that disappeared move to one of the same kind.
    if (!same(b.columns, local.columns) && b.columns.length) {
      // Keep each column's own settings (e.g. its sort order), which aren't shared.
      const own = new Map(p.columns.map((c) => [c.id, c]));
      proj.columns = b.columns.map((c) => ({ ...own.get(c.id), id: c.id, name: c.name, kind: c.kind }));
      const ids = new Set(proj.columns.map((c) => c.id));
      const kindOf = new Map(p.columns.map((c) => [c.id, c.kind]));
      const moved = this.stories().filter((s) => !ids.has(s.columnId));
      for (const s of moved) {
        const k = kindOf.get(s.columnId);
        const to = proj.columns.find((c) => c.kind === k) ?? proj.columns[0];
        this.patchStory(s.id, { columnId: to.id, updatedAt: now() });
      }
    }
    if (Object.keys(proj).length) this.patchProject(proj);
    if (!same(b.labels, local.labels)) this.applyLabels(b.labels);
    // Card order.
    const byIssue = this.issueToStory();
    for (const [n, order] of Object.entries(b.order)) {
      const sid = byIssue.get(Number(n));
      const s = sid ? this.stories().find((x) => x.id === sid) : undefined;
      if (s && s.order !== order) this.patchStory(s.id, { order });
    }
    // Due dates (a story missing from the map has none).
    for (const s of this.stories()) {
      const n = this.link.storyIssue[s.id];
      if (!n) continue;
      const want = b.due[n] ?? null;
      if ((s.dueDate ?? null) !== want) this.patchStory(s.id, { dueDate: want });
    }
    // Epic colours / start dates.
    const epicByMilestone = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [String(m.number), eid]));
    for (const [n, v] of Object.entries(b.epics)) {
      const eid = epicByMilestone.get(n);
      const e = eid ? this.data.epics.find((x) => x.id === eid) : undefined;
      if (e && (e.color !== v.color || e.startDate !== v.startDate))
        this.mutate((d) => ({ ...d, epics: d.epics.map((x) => (x.id === e.id ? { ...x, color: v.color, startDate: v.startDate } : x)) }));
    }
  }

  /** Labels from board.json: same ids everywhere; renames and deletions carry over. */
  private applyLabels(want: BoardFile['labels']) {
    const p = this.project();
    let labels = [...p.labels];
    const remap = new Map<string, string>(); // local id -> board id (same label, created separately)
    for (const [id, v] of Object.entries(want)) {
      const mine = labels.find((l) => l.id === id);
      if (mine) {
        if (mine.name !== v.name) this.renameInBases(mine.name, v.name);
        labels = labels.map((l) => (l.id === id ? { ...l, name: v.name, color: v.color } : l));
        continue;
      }
      const twin = labels.find((l) => l.name.toLowerCase() === v.name.toLowerCase() && !(l.id in want));
      if (twin) {
        remap.set(twin.id, id);
        labels = labels.map((l) => (l.id === twin.id ? { id, name: v.name, color: v.color } : l));
        if (this.link.labels[twin.id]) {
          this.link.labels[id] = this.link.labels[twin.id];
          delete this.link.labels[twin.id];
        }
      } else {
        labels.push({ id, name: v.name, color: v.color });
        this.link.labels[id] = { name: v.name, color: v.color };
      }
    }
    // Deleted by a teammate (and not new here): remove it.
    const base = this.link.board?.labels ?? {};
    const gone = labels.filter((l) => !(l.id in want) && l.id in base).map((l) => l.id);
    for (const id of gone) {
      this.dropFromBases(labels.find((l) => l.id === id)!.name);
      delete this.link.labels[id];
    }
    labels = labels.filter((l) => !gone.includes(l.id));
    this.patchProject({ labels });
    if (remap.size || gone.length)
      this.mutate((d) => ({
        ...d,
        stories: d.stories.map((s) =>
          s.projectId === p.id && s.labelIds.some((x) => remap.has(x) || gone.includes(x))
            ? { ...s, labelIds: s.labelIds.map((x) => remap.get(x) ?? x).filter((x) => !gone.includes(x)) }
            : s,
        ),
      }));
  }

  /** A label renamed on GitHub renames it on every issue without touching them: keep our memory in step. */
  private renameInBases(from: string, to: string) {
    for (const b of Object.values(this.link.issues))
      if (b.canon.labels.some((l) => l.toLowerCase() === from.toLowerCase()))
        b.canon = { ...b.canon, labels: sortLabels(b.canon.labels.map((l) => (l.toLowerCase() === from.toLowerCase() ? to : l))) };
  }
  private dropFromBases(name: string) {
    for (const b of Object.values(this.link.issues))
      if (b.canon.labels.some((l) => l.toLowerCase() === name.toLowerCase())) b.canon = { ...b.canon, labels: b.canon.labels.filter((l) => l.toLowerCase() !== name.toLowerCase()) };
  }

  /* --------------------------------- labels --------------------------------- */

  private async loadRepoLabels() {
    this.repoLabels = new Map((await this.gh.labels(this.link.repo)).map((l) => [l.name.toLowerCase(), l]));
  }

  private async ensureLabel(name: string, color: string) {
    if (this.repoLabels.has(name.toLowerCase())) return;
    const made = (await this.gh.createLabel(this.link.repo, name, color)) ?? (await this.gh.label(this.link.repo, name));
    this.repoLabels.set(name.toLowerCase(), made ?? { name, color });
  }

  /** GraphQL id of a repo label (looked up if we don't have it). */
  private async labelNode(name: string): Promise<string | null> {
    const hit = this.repoLabels.get(name.toLowerCase());
    if (hit?.node_id) return hit.node_id;
    const l = await this.gh.label(this.link.repo, name);
    if (l) this.repoLabels.set(name.toLowerCase(), l);
    return l?.node_id ?? null;
  }

  private async syncLabels() {
    await this.loadRepoLabels();
    if (this.link.readOnly) return;
    const p = this.project();
    const repo = this.link.repo;
    for (const l of p.labels) {
      const prev = this.link.labels[l.id];
      if (prev && prev.name !== l.name) {
        this.renameInBases(prev.name, l.name);
        const ok = await this.gh.updateLabel(repo, prev.name, { new_name: l.name, color: l.color });
        if (!ok) await this.ensureLabel(l.name, l.color);
        this.repoLabels.delete(prev.name.toLowerCase());
        this.repoLabels.set(l.name.toLowerCase(), { name: l.name, color: l.color });
      } else if (prev && prev.color !== l.color) {
        await this.gh.updateLabel(repo, l.name, { color: l.color });
      } else {
        await this.ensureLabel(l.name, l.color);
      }
      this.link.labels[l.id] = { name: l.name, color: l.color };
    }
    for (const [id, prev] of Object.entries(this.link.labels)) {
      if (p.labels.some((l) => l.id === id)) continue;
      this.dropFromBases(prev.name);
      await this.gh.deleteLabel(repo, prev.name);
      this.repoLabels.delete(prev.name.toLowerCase());
      delete this.link.labels[id];
    }
    // The plugin's own labels (type, priority, archived, deleted) exist up front, so a normal sync never has
    // to stop and create one: that keeps it at one request.
    for (const [name, color] of Object.entries(MANAGED_COLORS)) if (!name.startsWith('kind:')) await this.ensureLabel(name, color);
    // One status label per column; a renamed column renames its label (so every issue follows).
    for (const c of p.columns) {
      const want = statusLabel(c.name);
      const prev = this.link.columnLabels[c.id];
      if (prev && prev !== want && this.repoLabels.has(prev.toLowerCase()) && !this.repoLabels.has(want.toLowerCase())) {
        if (await this.gh.updateLabel(repo, prev, { new_name: want })) {
          const l = this.repoLabels.get(prev.toLowerCase())!;
          this.repoLabels.delete(prev.toLowerCase());
          this.repoLabels.set(want.toLowerCase(), { ...l, name: want });
        }
      }
      await this.ensureLabel(want, MANAGED_COLORS[`kind:${c.kind}`] ?? 'd0d7de');
      this.link.columnLabels[c.id] = want;
    }
  }

  private columnForLabel = (name: string): Column | undefined => {
    const p = this.project();
    const lower = name.toLowerCase();
    const byLabel = Object.entries(this.link.columnLabels).find(([, l]) => l.toLowerCase() === lower)?.[0];
    return p.columns.find((c) => c.id === byLabel) ?? p.columns.find((c) => statusLabel(c.name).toLowerCase() === lower);
  };

  /** Local label for a GitHub label name (created on first use, with GitHub's colour). */
  private localLabelId(name: string): string {
    const p = this.project();
    const hit = p.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const color = '#' + (this.repoLabels.get(name.toLowerCase())?.color ?? '8b949e');
    const label: Label = { id: uid(), name, color };
    this.patchProject({ labels: [...p.labels, label] });
    this.link.labels[label.id] = { name, color };
    return label.id;
  }

  /* ------------------------------- milestones -------------------------------- */

  private epicRecord(e: Epic): Omit<MilestoneBase, 'number'> {
    return { title: e.name, description: normBody(e.description.text), due: e.dueDate };
  }

  private async syncMilestones() {
    const repo = this.link.repo;
    const p = this.project();
    const remote = await this.gh.milestones(repo);
    for (const m of remote) if (m.node_id) this.milestoneNodes.set(m.number, m.node_id);
    const byNumber = new Map(remote.map((m) => [m.number, m]));
    const epicOf = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [m.number, eid]));
    const color = (n: number) => this.link.board?.epics[n]?.color ?? '#5e6ad2';

    // GitHub → app
    for (const m of remote) {
      const R = { title: m.title, description: this.fromGitHub(normBody(m.description)), due: m.due_on ? m.due_on.slice(0, 10) : null };
      const eid = epicOf.get(m.number);
      if (!eid) {
        const sameName = this.data.epics.find((e) => e.projectId === p.id && !this.link.milestones[e.id] && e.name === m.title);
        if (sameName) {
          this.link.milestones[sameName.id] = { number: m.number, ...this.epicRecord(sameName) };
          continue;
        }
        const md = this.ctx.markdown;
        const epic: Epic = {
          id: uid(),
          projectId: p.id,
          name: R.title,
          description: { blocks: R.description ? md.toBlocks(R.description) : [], text: R.description },
          color: color(m.number),
          startDate: this.link.board?.epics[m.number]?.startDate ?? null,
          dueDate: R.due,
          order: this.data.epics.length * 1000,
          createdAt: now(),
          updatedAt: now(),
        };
        this.mutate((d) => ({ ...d, epics: [...d.epics, epic] }));
        this.link.milestones[epic.id] = { number: m.number, ...R };
        this.stats.pulled++;
        continue;
      }
      const e = this.data.epics.find((x) => x.id === eid);
      if (!e) continue; // deleted locally: removed below
      const base = this.link.milestones[eid];
      const L = this.epicRecord(e);
      const prefer: Side = Date.parse(m.updated_at) > e.updatedAt ? 'remote' : 'local';
      const M = {
        title: pick(base.title, L.title, R.title, prefer).value,
        description: pick(base.description, L.description, R.description, prefer).value,
        due: pick(base.due, L.due, R.due, prefer).value,
      };
      if (!same(M, L)) {
        const md = this.ctx.markdown;
        this.mutate((d) => ({
          ...d,
          epics: d.epics.map((x) =>
            x.id === eid
              ? {
                  ...x,
                  name: M.title,
                  dueDate: M.due,
                  description: M.description === L.description ? x.description : { blocks: md.toBlocks(M.description), text: M.description },
                  updatedAt: now(),
                }
              : x,
          ),
        }));
        this.stats.pulled++;
      }
      this.link.milestones[eid] = { number: m.number, ...R };
    }

    if (this.link.readOnly) return;
    // app → GitHub
    for (const e of this.data.epics.filter((x) => x.projectId === p.id)) {
      const base = this.link.milestones[e.id];
      const L = this.epicRecord(e);
      const body = { title: L.title, description: this.toGitHub(L.description), due_on: L.due ? `${L.due}T12:00:00Z` : null };
      if (!base) {
        try {
          // GitHub rejects `due_on: null` on create ("nil is not a string"): leave it out instead.
          const { due_on, ...rest } = body;
          const m = await this.gh.createMilestone(repo, due_on ? body : rest);
          if (m.node_id) this.milestoneNodes.set(m.number, m.node_id);
          this.link.milestones[e.id] = { number: m.number, ...L, due: m.due_on ? m.due_on.slice(0, 10) : null };
        } catch (err) {
          if (!(err instanceof GitHubError && err.status === 422)) throw err;
          // A milestone with that title exists: adopt it, merge on the next run.
          const m = (await this.gh.milestones(repo)).find((x) => x.title === L.title);
          if (m) this.link.milestones[e.id] = { number: m.number, title: m.title, description: normBody(m.description), due: m.due_on?.slice(0, 10) ?? null };
          else {
            this.notice(`Couldn't create the milestone for epic “${L.title}”: ${err.message}`);
            continue;
          }
        }
        this.stats.pushed++;
      } else if (!byNumber.has(base.number)) {
        // Deleted on GitHub: delete the epic here too (its stories stay, without an epic).
        this.deleteEpicLocally(e.id);
        delete this.link.milestones[e.id];
        this.stats.pulled++;
      } else if (!same(L, { title: base.title, description: base.description, due: base.due })) {
        const m = await this.gh.updateMilestone(repo, base.number, body);
        this.link.milestones[e.id] = { number: m.number, ...L };
        this.stats.pushed++;
      }
    }
    for (const [eid, base] of Object.entries(this.link.milestones)) {
      if (this.data.epics.some((e) => e.id === eid)) continue;
      await this.gh.deleteMilestone(repo, base.number); // deleted in the app
      delete this.link.milestones[eid];
      this.stats.pushed++;
    }
  }

  private deleteEpicLocally(id: string) {
    this.mutate((d) => ({
      ...d,
      epics: d.epics.filter((e) => e.id !== id),
      stories: d.stories.map((s) => (s.epicId === id ? { ...s, epicId: null, updatedAt: now() } : s)),
    }));
  }

  /* --------------------------------- stories -------------------------------- */

  private issueToStory() {
    return new Map(Object.entries(this.link.storyIssue).map(([sid, n]) => [n, sid]));
  }

  private localCanon(s: Story): Canon {
    const p = this.project();
    const names = p.labels.filter((l) => s.labelIds.includes(l.id)).map((l) => l.name);
    return {
      title: s.title,
      body: normBody(s.description.text),
      column: s.columnId,
      archived: !!s.archivedAt,
      type: s.type,
      priority: s.priority,
      labels: sortLabels(names),
      epic: s.epicId,
      parent: s.parentId ? (this.link.storyIssue[s.parentId] ?? null) : null,
      attachments: (s.attachments ?? []).filter(syncable).map(attachmentKey),
    };
  }

  /** Link to a file in the repo that works for people with access (images show inline in the issue). */
  private fileUrl = (path: string) =>
    `${this.link.repoUrl.replace(/\/$/, '')}/blob/${encodeURIComponent(this.link.branch ?? 'main')}/${path.split('/').map(encodeURIComponent).join('/')}?raw=true`;

  /** The issue body for a story: its description and the attachments section. */
  private bodyFor(c: Canon) {
    return issueBody(this.toGitHub(c.body), c.attachments ?? [], this.fileUrl, this.paths.root);
  }

  /** New attachment list for a story from the merged keys (keeping files too big to sync). */
  private mergeAttachments(s: Story, keys: string[]): Attachment[] {
    const mine = new Map((s.attachments ?? []).map((a) => [attachmentKey(a), a]));
    const out: Attachment[] = [];
    for (const key of keys) {
      const have = mine.get(key);
      if (have) {
        out.push(have);
        continue;
      }
      const { id, name } = parseAttachmentKey(key);
      out.push({ id, name, type: mimeOf(name), size: 0, createdAt: now() });
      this.toFetch.add(id);
      (this.link.files ??= {})[id] = attachmentPath(id, name, this.paths.root);
    }
    for (const a of s.attachments ?? []) if (!syncable(a)) out.push(a);
    return out;
  }

  private remoteCanon(i: GhIssue, parent: number | null): Canon {
    const p = this.project();
    const epicOf = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [m.number, eid]));
    const c = remoteCanon(i, {
      columns: p.columns,
      columnForLabel: this.columnForLabel,
      localLabelName: (n) => p.labels.find((l) => l.name.toLowerCase() === n.toLowerCase())?.name ?? n,
      epicForMilestone: (n) => epicOf.get(n) ?? null,
      parent,
    });
    c.body = this.fromGitHub(c.body);
    return c;
  }

  /** Where a reference points on GitHub (null: not on GitHub, e.g. another project's story). */
  private refUrl = (kind: RefKind, ref: string): string | null => {
    const p = this.project();
    const repoUrl = this.link.repoUrl.replace(/\/$/, '');
    if (kind === 'story') {
      const keys = [p.key, this.link.sharedKey].filter(Boolean).map((k) => k!.toLowerCase());
      const s = this.stories().find((x) => x.id === ref || keys.some((k) => `${k}-${x.number}` === ref.toLowerCase()));
      const n = s ? this.link.storyIssue[s.id] : undefined;
      return n ? `${repoUrl}/issues/${n}` : null;
    }
    if (kind === 'epic') {
      const e = this.data.epics.find((x) => x.projectId === p.id && (x.id === ref || x.name.toLowerCase() === ref.toLowerCase()));
      const m = e ? this.link.milestones[e.id] : undefined;
      return m ? `${repoUrl}/milestone/${m.number}` : null;
    }
    const n = this.data.notes.find((x) => x.projectId === p.id && (x.id === ref || (x.title.trim() || 'Untitled note').toLowerCase() === ref.toLowerCase()));
    const b = n ? this.link.notes[n.id] : undefined;
    return b ? `${repoUrl}/blob/${encodeURIComponent(this.link.branch ?? 'main')}/${b.path.split('/').map(encodeURIComponent).join('/')}` : null;
  };

  /** Can more references in this story's body be linked than when it was last sent? */
  private relink(L: Canon, base: IssueBase) {
    return !!base.unresolved && unresolvedRefs(this.toGitHub(L.body)) < base.unresolved;
  }

  private toGitHub(md: string) {
    return md.includes('#pb:') ? toGitHubLinks(md, this.refUrl) : md;
  }

  private fromGitHub(md: string) {
    const p = this.project();
    const byIssue = this.issueToStory();
    return fromGitHubLinks(md, this.link.repoUrl, {
      issue: (n) => {
        const s = this.stories().find((x) => x.id === byIssue.get(n));
        return s ? `${p.key}-${s.number}` : null;
      },
      milestone: (n) => {
        const eid = Object.entries(this.link.milestones).find(([, m]) => m.number === n)?.[0];
        return this.data.epics.find((e) => e.id === eid)?.name ?? null;
      },
      notePath: (path) => {
        const id = Object.entries(this.link.notes).find(([, b]) => b.path === path)?.[0];
        const n = this.data.notes.find((x) => x.id === id);
        return n ? n.title.trim() || 'Untitled note' : null;
      },
    });
  }

  /** Give story `id` the number `n`; a story without an issue that holds `n` moves to a free number. */
  private renumber(id: string, n: number) {
    const p = this.project();
    const stories = this.stories();
    const holder = stories.find((s) => s.number === n && s.id !== id);
    let next = Math.max(p.nextNumber, n + 1, ...stories.map((s) => s.number + 1));
    const story = stories.find((s) => s.id === id);
    if (holder) {
      const holderIssue = this.link.storyIssue[holder.id];
      if (holderIssue === n) throw new Error(`Two stories claim issue #${n}`);
      this.patchStory(holder.id, { number: next }); // a story waiting for its issue: it gets its real number on push
      next++;
    }
    if (story && story.number !== n) {
      this.patchStory(id, { number: n });
      if (story.number > 0) this.notice(`${p.key}-${story.number} is now ${p.key}-${n} (its GitHub issue number).`);
    }
    if (next !== p.nextNumber) this.patchProject({ nextNumber: next });
  }

  /** Apply merged values to a local story (only fields that differ). */
  private applyCanon(s: Story, M: Canon, L: Canon) {
    const patch: Partial<Story> = {};
    if (M.title !== L.title) patch.title = M.title;
    if (M.body !== L.body) patch.description = { blocks: M.body ? this.ctx.markdown.toBlocks(M.body) : [], text: M.body };
    if (M.column !== L.column && M.column) {
      patch.columnId = M.column;
      const inTarget = this.stories().filter((x) => x.columnId === M.column);
      patch.order = (inTarget.length ? Math.max(...inTarget.map((x) => x.order)) : 0) + 1000;
    }
    if (M.archived !== L.archived) patch.archivedAt = M.archived ? now() : null;
    if (M.type !== L.type) patch.type = M.type;
    if (M.priority !== L.priority) patch.priority = M.priority;
    if (!same(M.labels, L.labels)) patch.labelIds = M.labels.map((n) => this.localLabelId(n));
    if (M.epic !== L.epic) patch.epicId = M.epic && this.data.epics.some((e) => e.id === M.epic) ? M.epic : null;
    if (!same(M.attachments, L.attachments)) patch.attachments = this.mergeAttachments(s, M.attachments ?? []);
    if (Object.keys(patch).length) {
      this.patchStory(s.id, { ...patch, updatedAt: now() });
      this.stats.pulled++;
    }
  }

  /** Set a story's parent from an issue number, keeping Boardpond's one-level rule. */
  private applyParent(storyId: string, parentIssue: number | null) {
    const byIssue = this.issueToStory();
    const parentId = parentIssue ? (byIssue.get(parentIssue) ?? null) : null;
    const stories = this.stories();
    const s = stories.find((x) => x.id === storyId);
    if (!s || s.parentId === parentId) return;
    if (parentId) {
      const parent = stories.find((x) => x.id === parentId);
      const hasChildren = stories.some((x) => x.parentId === storyId);
      if (!parent || parent.parentId || hasChildren || parentId === storyId) return; // would nest deeper
    }
    this.patchStory(storyId, { parentId, updatedAt: now() });
  }

  private importable(i: GhIssue) {
    if (Date.parse(i.created_at) >= Date.parse(this.link.linkedAt)) return true;
    if (this.link.importMode === 'all') return true;
    if (this.link.importMode === 'open') return i.state === 'open';
    return false;
  }

  private async pullIssues() {
    const repo = this.link.repo;
    const issues = await this.gh.issuesSince(repo, this.link.since);
    const parents: [string, number | null][] = [];
    let maxUpdated = this.link.since;
    for (const i of issues) {
      if (!maxUpdated || i.updated_at > maxUpdated) maxUpdated = i.updated_at;
      const n = i.number;
      const key = String(n);
      if (this.link.tombstones.includes(n)) continue;
      const base = this.link.issues[key];
      // Same timestamp as last time: skip, unless the content differs (GitHub times have 1 s precision,
      // so a teammate's edit in the same second as our write has the same updated_at).
      const known = parentFromIssue(i, repo);
      if (base && base.updatedAt === i.updated_at && same(this.remoteCanon(i, known === undefined ? base.canon.parent : known), base.canon)) continue;
      const byIssue = this.issueToStory();
      const sid = byIssue.get(n);
      const story = sid ? this.stories().find((s) => s.id === sid) : undefined;

      if (labelNames(i).some(isDeletedLabel)) {
        // Deleted by a teammate.
        if (story) this.mutate((d) => ({ ...d, stories: d.stories.filter((s) => s.id !== story.id).map((s) => (s.parentId === story.id ? { ...s, parentId: null } : s)) }));
        if (sid) delete this.link.storyIssue[sid];
        delete this.link.issues[key];
        this.link.tombstones.push(n);
        if (story) this.stats.pulled++;
        continue;
      }

      if (!base) {
        // An issue this computer created whose answer never reached us (connection lost): adopt it, or, if the
        // story already got its issue (the request was sent twice), close the copy.
        const mine = !this.me || !i.user || i.user.login.toLowerCase() === this.me.toLowerCase();
        const orphanOf = mine ? Object.entries(this.link.pending ?? {}).find(([id, p]) => p.title === i.title && i.created_at >= p.at && p.got !== n && this.stories().some((x) => x.id === id)) : undefined;
        if (orphanOf && this.link.storyIssue[orphanOf[0]]) {
          if (!this.link.readOnly) {
            await this.gh.updateIssue(repo, n, { state: 'closed', state_reason: 'not_planned', labels: [...labelNames(i), DELETED_LABEL] });
            this.notice(`Closed #${n}: an accidental copy of #${this.link.storyIssue[orphanOf[0]]} (the connection dropped while creating it).`);
          }
          this.link.tombstones.push(n);
          continue;
        }
        if (orphanOf) {
          const [id] = orphanOf;
          delete this.link.pending![id];
          this.link.storyIssue[id] = n;
          const parent = known !== undefined ? known : await this.gh.parentOf(repo, n);
          this.link.issues[key] = this.baseOf(i, this.remoteCanon(i, parent));
          this.renumber(id, n); // the push step then sends whatever the issue is missing
          continue;
        }
        if (!this.importable(i)) continue;
        const parent = known !== undefined ? known : await this.gh.parentOf(repo, n);
        const R = this.remoteCanon(i, parent);
        this.createLocalStory(i, R);
        parents.push([this.issueToStory().get(n)!, parent]);
        this.link.issues[key] = this.baseOf(i, R);
        this.stats.pulled++;
        continue;
      }

      const parent = known !== undefined ? known : await this.gh.parentOf(repo, n);
      const R = this.remoteCanon(i, parent);
      if (!story) {
        // Deleted here while it changed on GitHub: the push step closes it. Remember the new state.
        this.link.issues[key] = { ...base, nodeId: i.node_id ?? base.nodeId, state: stateKeyOf(i), updatedAt: i.updated_at };
        continue;
      }
      for (const key of R.attachments) {
        const { id, name } = parseAttachmentKey(key);
        (this.link.files ??= {})[id] = attachmentPath(id, name, this.paths.root);
      }
      const L = this.localCanon(story);
      const prefer: Side = Date.parse(i.updated_at) > story.updatedAt ? 'remote' : 'local';
      const M = {} as Record<string, unknown>;
      for (const f of CANON_FIELDS) M[f] = pick(base.canon[f], L[f], R[f], prefer).value;
      this.applyCanon(story, M as unknown as Canon, L);
      if (!same(M.parent, L.parent)) parents.push([story.id, M.parent as number | null]);
      this.link.issues[key] = this.baseOf(i, R);
    }
    for (const [sid, parent] of parents) this.applyParent(sid, parent);
    // Creates that were answered have now been checked for copies.
    for (const [id, p] of Object.entries(this.link.pending ?? {})) if (p.got) delete this.link.pending![id];
    this.link.since = maxUpdated;
    const p = this.project();
    const maxIssue = Math.max(0, ...Object.keys(this.link.issues).map(Number), ...this.link.tombstones);
    if (p.nextNumber <= maxIssue) this.patchProject({ nextNumber: maxIssue + 1 });
  }

  private createLocalStory(i: GhIssue, R: Canon) {
    const p = this.project();
    const id = uid();
    const column = R.column || p.columns[0].id;
    const inCol = this.stories().filter((s) => s.columnId === column);
    const order = this.link.board?.order[i.number] ?? (inCol.length ? Math.max(...inCol.map((s) => s.order)) : 0) + 1000;
    const story: Story = {
      id,
      projectId: p.id,
      number: -1, // set by renumber() below
      title: R.title,
      description: { blocks: R.body ? this.ctx.markdown.toBlocks(R.body) : [], text: R.body },
      epicId: R.epic && this.data.epics.some((e) => e.id === R.epic) ? R.epic : null,
      parentId: null,
      columnId: column,
      order,
      type: R.type,
      priority: R.priority,
      labelIds: [],
      attachments: [],
      dueDate: this.link.board?.due?.[i.number] ?? null,
      archivedAt: R.archived ? now() : null,
      createdAt: Date.parse(i.created_at) || now(),
      updatedAt: now(),
    };
    this.mutate((d) => ({ ...d, stories: [...d.stories, story] }));
    if (R.labels.length) this.patchStory(id, { labelIds: R.labels.map((n) => this.localLabelId(n)) });
    if (R.attachments.length) this.patchStory(id, { attachments: this.mergeAttachments(story, R.attachments) });
    this.link.storyIssue[id] = i.number;
    this.renumber(id, i.number);
  }

  /* ---------------------------------- push ------------------------------------ */

  /**
   * Send every change in as few requests as possible: all issue changes go in one GraphQL request, and all
   * files (board.json, notes) in one commit, in that same request. New stories need a second request: closing
   * them, linking them as sub-issues and writing their numbers in board.json all need the numbers GitHub gives.
   */
  private async push() {
    if (this.link.readOnly) return;
    await this.ensureNodeIds();
    for (let round = 0; round < 3; round++) {
      const { ops, creates } = await this.storyOps();
      if (creates) {
        await this.send(ops); // creates first; the next round closes / links / commits
        await this.persist();
        continue;
      }
      await this.commitAndSend(ops);
      return;
    }
  }

  /** Send `ops` together with the files commit; if someone committed meanwhile, merge their files and retry. */
  private async commitAndSend(ops: GqlOp[]) {
    for (let attempt = 0; ; attempt++) {
      const files = await this.fileChanges();
      let conflict = false;
      const commit = files ? await this.commitOp(files, () => (conflict = true)) : null;
      if (commit && !this.head) {
        // Empty repository: GitHub can't commit on a branch that doesn't exist yet. Create it with one file.
        await this.gh.writeFile(this.link.repo, this.paths.board, boardText(this.localBoard()), 'Boardpond: start syncing');
        this.head = await this.gh.head(this.link.repo, this.link.branch!);
        continue;
      }
      await this.send(commit ? [...ops, commit] : ops);
      await this.persist();
      ops = [];
      if (!conflict) return;
      if (attempt >= 2) {
        this.notice('The repository kept changing while syncing; the files will be sent on the next sync.');
        return;
      }
      // A teammate committed in between: read their files at the new head, merge, try again.
      this.head = await this.gh.head(this.link.repo, this.link.branch!);
      await this.pullBoard();
      await this.pullNotes();
    }
  }

  /** Send mutations, at most 40 per request (GitHub limits how much one request may do). */
  private async send(ops: GqlOp[]) {
    for (let i = 0; i < ops.length; i += 40) {
      const chunk = ops.slice(i, i + 40);
      const defs = chunk.map((o, k) => `$i${k}: ${o.inputType}!`).join(', ');
      const fields = chunk.map((o, k) => `  o${k}: ${o.field}(input: $i${k}) { ${o.select} }`).join('\n');
      const vars = Object.fromEntries(chunk.map((o, k) => [`i${k}`, o.input]));
      const { data, errors } = await this.gh.graphql<Record<string, unknown>>(`mutation(${defs}) {\n${fields}\n}`, vars);
      chunk.forEach((o, k) => {
        const err = errors.find((e) => e.path?.[0] === `o${k}`);
        const res = data?.[`o${k}`];
        if (res && !err) o.done(res as Record<string, any>);
        else o.fail(err ?? { message: 'GitHub returned no result' });
      });
    }
  }

  /** GraphQL ids for issues we knew before they were stored (one query for all of them). */
  private async ensureNodeIds() {
    const missing = Object.entries(this.link.issues).filter(([, b]) => !b.nodeId).map(([n]) => Number(n));
    if (!missing.length) return;
    const [owner, name] = this.link.repo.split('/');
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      const q = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n${chunk.map((n) => `  n${n}: issue(number: ${n}) { id }`).join('\n')}\n} }`;
      const { data } = await this.gh.graphql<{ repository: Record<string, { id: string } | null> | null }>(q, { owner, name });
      for (const n of chunk) {
        const id = data?.repository?.[`n${n}`]?.id;
        if (id) this.link.issues[n] = { ...this.link.issues[n], nodeId: id };
      }
    }
  }

  /** The mutations that make GitHub's issues match the stories. */
  private async storyOps(): Promise<{ ops: GqlOp[]; creates: number }> {
    const repo = this.link.repo;
    const p = () => this.project();
    const colOf = (id: string) => p().columns.find((c) => c.id === id);
    const labelNamesFor = async (c: Canon) => {
      const col = colOf(c.column);
      const names = issueLabels(c, col, col ? this.link.columnLabels[col.id] : undefined);
      for (const n of names) {
        const lower = n.toLowerCase();
        const managed = MANAGED_COLORS[lower] ?? (col && lower === (this.link.columnLabels[col.id] ?? '').toLowerCase() ? MANAGED_COLORS[`kind:${col.kind}`] : undefined);
        const local = p().labels.find((l) => l.name.toLowerCase() === lower)?.color;
        await this.ensureLabel(n, managed ?? local ?? '8b949e');
      }
      return names;
    };
    const labelIds = async (names: string[]) => (await Promise.all(names.map((n) => this.labelNode(n)))).filter((x): x is string => !!x);
    const milestoneOf = (epic: string | null) => (epic ? (this.link.milestones[epic]?.number ?? null) : null);
    const milestoneNode = (epic: string | null) => {
      const n = milestoneOf(epic);
      return n ? (this.milestoneNodes.get(n) ?? null) : null;
    };
    const ops: GqlOp[] = [];
    let creates = 0;

    for (const s of this.stories()) {
      let n = this.link.storyIssue[s.id];
      if (n && !this.link.issues[n]) {
        delete this.link.storyIssue[s.id];
        n = undefined as unknown as number;
      }
      const L = this.localCanon(s);
      const col = colOf(L.column);
      const want = stateKey(issueState(L, col));

      if (!n) {
        if (!this.link.repoNodeId) throw new Error(`Can't find ${repo} on GitHub.`);
        const title = L.title || 'Untitled';
        const names = await labelNamesFor(L);
        (this.link.pending ??= {})[s.id] = { title, at: new Date(this.gh.now() - 10 * 60_000).toISOString() };
        const ms = milestoneNode(L.epic);
        creates++;
        ops.push({
          field: 'createIssue',
          inputType: 'CreateIssueInput',
          input: { repositoryId: this.link.repoNodeId, title, body: this.bodyFor(L), labelIds: await labelIds(names), ...(ms ? { milestoneId: ms } : {}) },
          select: 'issue { id databaseId number url createdAt updatedAt }',
          done: (r) => {
            const i = r.issue;
            // What GitHub has now (open, not linked): the next round closes / links it if the story needs that.
            const sent = {
              id: i.databaseId,
              node_id: i.id,
              number: i.number,
              title,
              body: this.bodyFor(L),
              state: 'open',
              labels: names.map((name) => ({ name })),
              milestone: milestoneOf(L.epic) ? { number: milestoneOf(L.epic)! } : null,
              html_url: i.url,
              created_at: i.createdAt,
              updated_at: i.updatedAt,
            } as GhIssue;
            this.link.pending![s.id] = { ...this.link.pending![s.id], got: i.number };
            this.link.storyIssue[s.id] = i.number;
            this.link.issues[i.number] = { ...this.baseOf(sent, this.remoteCanon(sent, null)), unresolved: unresolvedRefs(this.toGitHub(L.body)) };
            this.renumber(s.id, i.number);
            this.stats.created++;
          },
          fail: (e) => this.notice(`Couldn't create an issue for “${title}”: ${e.message}`),
        });
        continue;
      }

      if (s.number !== n) this.renumber(s.id, n);
      const base = this.link.issues[n];
      const have = base.state ?? stateKey(issueState(base.canon, colOf(base.canon.column)));
      const changed = CANON_FIELDS.filter((f) => !same(L[f], base.canon[f]));
      const relink = this.relink(L, base);
      if (!changed.length && have === want && !relink) continue;
      if (!base.nodeId) continue; // not found on GitHub: picked up again by the next pull

      // All of this story's mutations; its base moves on only if every one of them worked.
      const group = { left: 0, ok: true, updatedAt: base.updatedAt };
      const finish = () => {
        if (--group.left || !group.ok) return;
        this.link.issues[n] = { ...this.link.issues[n], canon: L, state: want, updatedAt: group.updatedAt, unresolved: unresolvedRefs(this.toGitHub(L.body)) };
        this.stats.pushed++;
      };
      const add = (op: Omit<GqlOp, 'done' | 'fail'>, soft = false) => {
        group.left++;
        ops.push({
          ...op,
          done: (r) => {
            const t = r.issue?.updatedAt ?? r.subIssue?.updatedAt;
            if (t && t > group.updatedAt) group.updatedAt = t;
            finish();
          },
          fail: (e) => {
            if (soft) this.notice(`Couldn't link sub task #${n} on GitHub: ${e.message}`);
            else group.ok = false;
            finish();
          },
        });
      };

      const input: Record<string, unknown> = {};
      if (changed.includes('title')) input.title = L.title || 'Untitled';
      if (changed.includes('body') || changed.includes('attachments') || relink) input.body = this.bodyFor(L);
      if (changed.some((f) => f === 'labels' || f === 'column' || f === 'archived' || f === 'type' || f === 'priority')) input.labelIds = await labelIds(await labelNamesFor(L));
      if (changed.includes('epic')) input.milestoneId = milestoneNode(L.epic);
      if (Object.keys(input).length) add({ field: 'updateIssue', inputType: 'UpdateIssueInput', input: { id: base.nodeId, ...input }, select: 'issue { updatedAt }' });
      if (have !== want) {
        if (have !== 'open') add({ field: 'reopenIssue', inputType: 'ReopenIssueInput', input: { issueId: base.nodeId }, select: 'issue { updatedAt }' });
        if (want !== 'open')
          add({ field: 'closeIssue', inputType: 'CloseIssueInput', input: { issueId: base.nodeId, stateReason: want === 'closed:not_planned' ? 'NOT_PLANNED' : 'COMPLETED' }, select: 'issue { updatedAt }' });
      }
      if (changed.includes('parent')) {
        if (L.parent) {
          const parentNode = this.link.issues[L.parent]?.nodeId;
          if (!parentNode) continue; // parent not on GitHub yet: next round
          add({ field: 'addSubIssue', inputType: 'AddSubIssueInput', input: { issueId: parentNode, subIssueId: base.nodeId, replaceParent: true }, select: 'subIssue { updatedAt }' }, true);
        } else if (base.canon.parent) {
          const oldParent = this.link.issues[base.canon.parent]?.nodeId;
          if (oldParent) add({ field: 'removeSubIssue', inputType: 'RemoveSubIssueInput', input: { issueId: oldParent, subIssueId: base.nodeId }, select: 'subIssue { updatedAt }' }, true);
        }
      }
      if (!group.left) {
        // Nothing to send after all (e.g. a parent change for a parent GitHub doesn't know): settle the base.
        group.left = 1;
        finish();
      }
    }

    // Stories deleted in the app: close the issue and mark it, so teammates delete it too.
    const ids = new Set(this.stories().map((x) => x.id));
    for (const [sid, n] of Object.entries(this.link.storyIssue)) {
      if (ids.has(sid)) continue;
      const base = this.link.issues[n];
      const gone = () => {
        delete this.link.storyIssue[sid];
        delete this.link.issues[n];
        if (!this.link.tombstones.includes(n)) this.link.tombstones.push(n);
        this.stats.pushed++;
      };
      if (!base?.nodeId) {
        gone();
        continue;
      }
      await this.ensureLabel(DELETED_LABEL, MANAGED_COLORS[DELETED_LABEL]);
      const names = [...base.canon.labels, DELETED_LABEL];
      const group = { left: 0, ok: true };
      const finish = () => {
        if (!--group.left && group.ok) gone();
      };
      const add = (op: Omit<GqlOp, 'done' | 'fail'>) => {
        group.left++;
        ops.push({ ...op, done: finish, fail: (e) => ((group.ok = /not.?found|could not resolve/i.test(e.message) && group.ok), finish()) });
      };
      add({ field: 'updateIssue', inputType: 'UpdateIssueInput', input: { id: base.nodeId, labelIds: await labelIds(names) }, select: 'issue { updatedAt }' });
      const have = base.state ?? 'open';
      if (have === 'closed:completed') add({ field: 'reopenIssue', inputType: 'ReopenIssueInput', input: { issueId: base.nodeId }, select: 'issue { updatedAt }' });
      if (have !== 'closed:not_planned') add({ field: 'closeIssue', inputType: 'CloseIssueInput', input: { issueId: base.nodeId, stateReason: 'NOT_PLANNED' }, select: 'issue { updatedAt }' });
    }
    return { ops, creates };
  }

  /** Files that differ from what's in the repo: board.json and notes. Null when there's nothing to commit. */
  private async fileChanges(): Promise<FileChanges | null> {
    const additions: FileChanges['additions'] = [];
    const deletions: FileChanges['deletions'] = [];
    const local = this.localBoard();
    if (!this.link.board || !this.link.boardSha || !same(local, this.link.board)) {
      additions.push({
        path: this.paths.board,
        text: boardText(local),
        apply: (sha) => {
          this.link.board = local;
          this.link.boardSha = sha;
        },
      });
    }
    const p = this.project();
    const notes = this.data.notes.filter((n) => n.projectId === p.id);
    for (const n of notes) {
      const text = this.noteMarkdown(n);
      const base = this.link.notes[n.id];
      if (base && text === base.localText && n.title === base.title && n.pinned === base.pinned) continue;
      const path = base?.path ?? `${this.paths.notes}/${slugify(n.title)}-${n.id.replace(/[^a-z0-9]/gi, '').slice(0, 8)}.md`;
      const title = n.title, pinned = n.pinned;
      additions.push({
        path,
        text: noteText(n, this.toGitHub(text)),
        apply: (sha) => {
          this.link.notes[n.id] = { path, sha, title, pinned, text, localText: text };
          this.stats.notes++;
        },
      });
    }
    // Attachments: upload files the repo doesn't have; delete files no story uses any more.
    const files = (this.link.files ??= {});
    const used = new Map<string, Attachment>();
    for (const st of this.stories()) for (const a of st.attachments ?? []) if (syncable(a)) used.set(a.id, a);
    let budget = 40 * 1024 * 1024; // keep one sync request a reasonable size; the rest goes next time
    for (const [id, a] of used) {
      if (files[id] || this.link.missing?.includes(id)) continue;
      const blob = await this.ctx.attachments.get(id, a.type);
      if (!blob) continue; // not on this computer
      if (blob.size > budget && additions.length) {
        this.notice('Some attachments will be uploaded on the next sync (too much for one go).');
        break;
      }
      budget -= blob.size;
      const path = attachmentPath(id, a.name, this.paths.root);
      additions.push({ path, bytes: new Uint8Array(await blob.arrayBuffer()), apply: () => void (files[id] = path) });
    }
    for (const [id, path] of Object.entries(files)) {
      if (used.has(id)) continue;
      // Only if it's still there (a teammate may have removed it already): a missing path fails the commit.
      const dir = path.slice(0, path.lastIndexOf('/'));
      const still = (await this.gh.listDir(this.link.repo, dir, this.head ?? undefined)).some((f) => f.path === path);
      if (!still) {
        delete files[id];
        continue;
      }
      deletions.push({ path, apply: () => void delete files[id] });
    }
    for (const [id, base] of Object.entries(this.link.notes)) {
      if (notes.some((n) => n.id === id)) continue;
      deletions.push({
        path: base.path,
        apply: () => {
          delete this.link.notes[id];
          this.stats.notes++;
        },
      });
    }
    return additions.length || deletions.length ? { additions, deletions } : null;
  }

  /** One commit with every file change, made only if the branch is still where we read it. */
  private async commitOp(files: FileChanges, onConflict: () => void): Promise<GqlOp> {
    const shas = await Promise.all(files.additions.map((a) => gitBlobSha(a.bytes ?? a.text ?? '')));
    const isAtt = (path: string) => path.startsWith(this.paths.attachments + '/');
    const notesAdded = files.additions.filter((a) => a.path !== this.paths.board && !isAtt(a.path)).length;
    const attAdded = files.additions.filter((a) => isAtt(a.path)).length;
    const what = [
      files.additions.some((a) => a.path === this.paths.board) && 'board',
      notesAdded && `${notesAdded} note(s)`,
      attAdded && `${attAdded} attachment(s)`,
      files.deletions.length && `${files.deletions.length} deleted file(s)`,
    ].filter(Boolean);
    return {
      field: 'createCommitOnBranch',
      inputType: 'CreateCommitOnBranchInput',
      input: {
        branch: { repositoryNameWithOwner: this.link.repo, branchName: this.link.branch },
        expectedHeadOid: this.head,
        message: { headline: `Boardpond: sync ${what.join(', ')}` },
        fileChanges: {
          additions: files.additions.map((a) => ({ path: a.path, contents: a.bytes ? bytesToBase64(a.bytes) : utf8ToBase64(a.text ?? '') })),
          deletions: files.deletions.map((d) => ({ path: d.path })),
        },
      },
      select: 'commit { oid }',
      done: (r) => {
        this.head = r.commit.oid;
        files.additions.forEach((a, k) => a.apply(shas[k]));
        files.deletions.forEach((d) => d.apply());
      },
      fail: (e) => {
        if (/expected|head|oid|stale|not.*(point|match)|conflict/i.test(e.message)) onConflict();
        else this.notice(`Couldn't save files (board, notes, attachments) to GitHub: ${e.message}`);
      },
    };
  }

  /* ---------------------------------- notes ---------------------------------- */

  private noteMarkdown(n: Note) {
    return this.ctx.markdown.fromBlocks(n.content ?? []).trim();
  }

  /** Download teammates' attachment files (and ones that failed last time). */
  private async fetchAttachments() {
    const want = new Set([...this.toFetch, ...(this.link.missing ?? [])]);
    this.toFetch.clear();
    if (!want.size) return;
    const missing: string[] = [];
    for (const id of want) {
      const holder = this.stories().find((s) => (s.attachments ?? []).some((a) => a.id === id));
      const a = holder?.attachments.find((x) => x.id === id);
      if (!holder || !a) continue; // removed meanwhile
      try {
        const bytes = await this.gh.readBinary(this.link.repo, attachmentPath(a.id, a.name, this.paths.root), this.head ?? undefined);
        if (!bytes) throw new Error('not in the repository yet');
        await this.ctx.attachments.put(id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: a.type }));
        // Every story that lists it (copies share the file) gets the real size.
        for (const st of this.stories())
          if ((st.attachments ?? []).some((x) => x.id === id && x.size !== bytes.length))
            this.patchStory(st.id, { attachments: st.attachments.map((x) => (x.id === id ? { ...x, size: bytes.length } : x)) });
      } catch (err) {
        missing.push(id);
        this.notice(`Couldn't download attachment “${a.name}” (${(err as Error).message}); trying again next sync.`);
      }
    }
    this.link.missing = missing.length ? missing : undefined;
  }

  private async pullNotes() {
    const repo = this.link.repo;
    const md = this.ctx.markdown;
    const p = this.project();
    const files = (await this.gh.listDir(repo, this.paths.notes, this.head ?? undefined)).filter((f) => f.name.endsWith('.md'));
    const byPath = new Map(files.map((f) => [f.path, f]));
    const noteOfPath = new Map(Object.entries(this.link.notes).map(([id, b]) => [b.path, id]));
    const notes = () => this.data.notes.filter((n) => n.projectId === p.id);
    const setNote = (id: string, patch: Partial<Note>) =>
      this.mutate((d) => ({ ...d, notes: d.notes.map((n) => (n.id === id ? { ...n, ...patch, updatedAt: now() } : n)) }));

    // GitHub → app
    for (const f of files) {
      const knownId = noteOfPath.get(f.path);
      const base = knownId ? this.link.notes[knownId] : undefined;
      if (base && base.sha === f.sha) continue;
      const file = await this.gh.readFile(repo, f.path, this.head ?? undefined);
      if (!file) continue;
      const parsed = parseNote(file.text, f.name.replace(/\.md$/, ''));
      parsed.body = this.fromGitHub(parsed.body);
      const id = knownId ?? parsed.id ?? `gh-${slugify(f.path)}`;
      const local = notes().find((n) => n.id === id);
      const remoteBlocks = parsed.body ? md.toBlocks(parsed.body) : [];
      const record = (localText: string): NoteBase => ({ path: f.path, sha: file.sha, title: parsed.title, pinned: parsed.pinned, text: parsed.body, localText });

      if (!local) {
        // New on GitHub, or deleted here while edited on GitHub (the edit wins: bring it back).
        const note: Note = { id, projectId: p.id, title: parsed.title, content: remoteBlocks, excerpt: excerpt(parsed.body), pinned: parsed.pinned, createdAt: now(), updatedAt: now() };
        this.mutate((d) => ({ ...d, notes: [...d.notes, note] }));
        this.link.notes[id] = record(md.fromBlocks(remoteBlocks).trim());
        this.stats.notes++;
        continue;
      }

      const localText = this.noteMarkdown(local);
      const localChanged = !base || localText !== base.localText;
      const prefer: Side = 'remote';
      const title = pick(base?.title, local.title, parsed.title, prefer).value;
      const pinned = pick(base?.pinned, local.pinned, parsed.pinned, prefer).value;
      if (!localChanged || localText === parsed.body) {
        setNote(id, { title, pinned, content: remoteBlocks, excerpt: excerpt(parsed.body) });
      } else {
        const merged = base ? mergeText(base.text, localText, parsed.body) : { text: parsed.body, conflict: localText !== parsed.body };
        if (!merged.conflict) {
          setNote(id, { title, pinned, content: md.toBlocks(merged.text), excerpt: excerpt(merged.text) });
        } else {
          // Both changed the same lines: GitHub's version stays the note; ours is kept as a copy.
          setNote(id, { title, pinned, content: remoteBlocks, excerpt: excerpt(parsed.body) });
          const copy: Note = {
            id: uid(),
            projectId: p.id,
            title: `${local.title} (your conflicting copy)`,
            content: local.content,
            excerpt: local.excerpt,
            pinned: false,
            createdAt: now(),
            updatedAt: now(),
          };
          this.mutate((d) => ({ ...d, notes: [...d.notes, copy] }));
          this.notice(`Note “${local.title}” was changed on both sides: your version was saved as “${copy.title}”.`);
        }
      }
      // Base = GitHub's version as the editor renders it: a merged result differs from it and gets uploaded.
      this.link.notes[id] = record(md.fromBlocks(remoteBlocks).trim());
      this.stats.notes++;
    }

    // Deleted on GitHub
    for (const [id, base] of Object.entries(this.link.notes)) {
      if (byPath.has(base.path)) continue;
      const local = notes().find((n) => n.id === id);
      if (local && this.noteMarkdown(local) === base.localText && local.title === base.title) {
        this.mutate((d) => ({ ...d, notes: d.notes.filter((n) => n.id !== id) }));
        this.stats.notes++;
      }
      delete this.link.notes[id]; // an edited note is uploaded again by push()
    }
  }
}
