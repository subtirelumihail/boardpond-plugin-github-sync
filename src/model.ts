/**
 * How Boardpond data maps onto GitHub. Pure functions (no network), shared by the engine and tests.
 *
 *   story            ↔ issue (the story number IS the issue number)
 *   column           ↔ label "status: <column name>"   (+ closed when the column is a Done column)
 *   archived         ↔ label "archived"                  (+ closed)
 *   type / priority  ↔ labels "type: bug", "priority: high"
 *   labels           ↔ labels
 *   epic             ↔ milestone
 *   sub task         ↔ sub-issue
 *   notes            ↔ .boardpond/notes/*.md
 *   columns, card order, due dates, epic colours/start dates ↔ .boardpond/board.json
 */
import type { Column, Priority, StoryType } from '../types/boardpond';

/** The repo folder for Boardpond's files. Repos set up before the rename to Boardpond keep `.projectboard`. */
export const DATA_DIR = '.boardpond';
export const LEGACY_DATA_DIR = '.projectboard';
export const repoPaths = (root: string = DATA_DIR) => ({ root, board: `${root}/board.json`, notes: `${root}/notes`, attachments: `${root}/attachments` });
/** Either folder, in a regular expression. */
const DIRS_RE = '\\.(?:boardpond|projectboard)';
export const BOARD_PATH = repoPaths().board;
export const LEGACY_BOARD_PATH = repoPaths(LEGACY_DATA_DIR).board;

export const STATUS_PREFIX = 'status: ';
export const TYPE_PREFIX = 'type: ';
export const PRIORITY_PREFIX = 'priority: ';
export const ARCHIVED_LABEL = 'archived';
/** Put on an issue when its story is deleted in Boardpond: teammates delete it too. */
export const DELETED_LABEL = 'deleted in Boardpond';
/** The same, from before the rename. */
export const LEGACY_DELETED_LABEL = 'deleted in Boardpond';
export const isDeletedLabel = (name: string) => [DELETED_LABEL, LEGACY_DELETED_LABEL].some((l) => l.toLowerCase() === name.toLowerCase());

export const TYPES: StoryType[] = ['task', 'bug', 'feature', 'improvement'];
export const PRIORITIES: Priority[] = ['none', 'low', 'medium', 'high', 'urgent'];

export const MANAGED_COLORS: Record<string, string> = {
  'kind:backlog': 'c5c9d0',
  'kind:todo': 'd0d7de',
  'kind:doing': 'f5a524',
  'kind:done': '30a46c',
  'type: bug': 'e5484d',
  'type: feature': '8e4ec6',
  'type: improvement': '12a594',
  'priority: low': 'b0b7c3',
  'priority: medium': 'f5a524',
  'priority: high': 'f76b15',
  'priority: urgent': 'e5484d',
  [ARCHIVED_LABEL]: '8b949e',
  [DELETED_LABEL]: 'b31d28',
};

export const isManaged = (name: string) => {
  const n = name.toLowerCase();
  return n.startsWith(STATUS_PREFIX) || n.startsWith(TYPE_PREFIX) || n.startsWith(PRIORITY_PREFIX) || n === ARCHIVED_LABEL || isDeletedLabel(n);
};

export const statusLabel = (columnName: string) => STATUS_PREFIX + columnName;

/** The part of a story that lives on its issue: what we compare and merge. */
export interface Canon {
  title: string;
  body: string;
  /** Column id. */
  column: string;
  archived: boolean;
  type: StoryType;
  priority: Priority;
  /** User label names (no managed labels), sorted case-insensitively. */
  labels: string[];
  /** Epic id. */
  epic: string | null;
  /** Parent issue number. */
  parent: number | null;
  /** Attachments as `<id>/<file name>`, in the story's order. */
  attachments: string[];
}

export const CANON_FIELDS: (keyof Canon)[] = ['title', 'body', 'column', 'archived', 'type', 'priority', 'labels', 'epic', 'parent', 'attachments'];

/* ------------------------------- attachments ------------------------------- */
/*
 * GitHub's API can't upload issue attachments, so the files are committed to the repo
 * (`.boardpond/attachments/<id>/<name>`) and the issue body ends with a section linking to them, after a
 * hidden marker. That section is ours: it's not part of the story's description, and is rewritten on each push.
 */
export const ATTACHMENTS_MARK = '<!-- boardpond:attachments (generated, edits here are replaced) -->';
const MARK_RE = /\n*<!-- (?:boardpond|projectboard):attachments[^>]*-->[\s\S]*$/;

/** File name as stored in the repo (no folders, no characters git or URLs choke on). */
export const repoFileName = (name: string) => name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/^\.+/, '').slice(0, 120) || 'file';
/** Same on both sides: the id and the file name as stored in the repo. */
export const attachmentKey = (a: { id: string; name: string }) => `${a.id.replace(/[^a-z0-9-]/gi, '')}/${repoFileName(a.name)}`;
export function parseAttachmentKey(key: string): { id: string; name: string } {
  const i = key.indexOf('/');
  return i < 0 ? { id: key, name: key } : { id: key.slice(0, i), name: key.slice(i + 1) };
}
export const attachmentPath = (id: string, name: string, root: string = DATA_DIR) =>
  `${repoPaths(root).attachments}/${id.replace(/[^a-z0-9-]/gi, '')}/${repoFileName(name)}`;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;

/** The issue body: the description, then the attachments section (if any). */
export function issueBody(body: string, attachments: string[], fileUrl: (path: string) => string, root: string = DATA_DIR): string {
  if (!attachments.length) return body;
  const lines = attachments.map((key) => {
    const { id, name } = parseAttachmentKey(key);
    const url = fileUrl(attachmentPath(id, name, root));
    const label = name.replace(/[[\]]/g, '');
    return IMAGE_EXT.test(name) ? `![${label}](${url})` : `- 📎 [${label}](${url})`;
  });
  return `${body}${body ? '\n\n' : ''}${ATTACHMENTS_MARK}\n---\n**Attachments**\n\n${lines.join('\n\n')}`;
}

/** Split an issue body into the description and the attachments listed in our section. */
export function splitIssueBody(raw: string | null | undefined): { body: string; attachments: string[] } {
  const text = (raw ?? '').replace(/\r\n?/g, '\n');
  const m = MARK_RE.exec(text);
  if (!m) return { body: normBody(text), attachments: [] };
  const attachments: string[] = [];
  const re = new RegExp(`${DIRS_RE}/attachments/([a-z0-9-]+)/([^)?#\\s]+)`, 'gi');
  for (const hit of m[0].matchAll(re)) {
    let name = hit[2];
    try {
      name = decodeURIComponent(name);
    } catch {
      /* keep */
    }
    const key = `${hit[1]}/${name}`;
    if (!attachments.includes(key)) attachments.push(key);
  }
  return { body: normBody(text.slice(0, m.index)), attachments };
}

/** GitHub turns \n into \r\n when people edit in the browser; trailing space is noise. */
export const normBody = (s: string | null | undefined) => (s ?? '').replace(/\r\n?/g, '\n').trim();

export const sortLabels = (names: string[]) => [...new Set(names)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

export interface RemoteIssueLike {
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  state_reason?: string | null;
  labels: (string | { name: string })[];
  milestone: { number: number } | null;
}

export const labelNames = (i: { labels: (string | { name: string })[] }) => i.labels.map((l) => (typeof l === 'string' ? l : l.name));

/**
 * Read an issue as a story. `columnForLabel` resolves "status: X" (by the label we created for a column,
 * then by column name). Rules for the column:
 *  - open issue: its status column, unless that's a Done column (it was reopened) → first To Do column;
 *  - closed as completed: its status column if that's a Done column, else the first Done column;
 *  - closed as not planned: archived, in its status column.
 */
export function remoteCanon(
  issue: RemoteIssueLike,
  opts: {
    columns: Column[];
    columnForLabel: (name: string) => Column | undefined;
    localLabelName: (name: string) => string;
    epicForMilestone: (n: number) => string | null;
    parent: number | null;
  },
): Canon {
  const names = labelNames(issue);
  const lower = names.map((n) => n.toLowerCase());
  const statusName = names.find((n) => n.toLowerCase().startsWith(STATUS_PREFIX));
  let col = statusName ? opts.columnForLabel(statusName) : undefined;
  const firstOf = (k: Column['kind']) => opts.columns.find((c) => c.kind === k);
  const firstOpen = firstOf('todo') ?? opts.columns.find((c) => c.kind !== 'done') ?? opts.columns[0];
  const notPlanned = issue.state === 'closed' && issue.state_reason === 'not_planned';
  const archived = lower.includes(ARCHIVED_LABEL) || notPlanned;
  if (issue.state === 'open') {
    if (!col || col.kind === 'done') col = archived ? (col ?? firstOpen) : firstOpen;
  } else if (notPlanned) {
    col ??= firstOpen;
  } else if (!col || col.kind !== 'done') {
    col = archived && col ? col : (firstOf('done') ?? col ?? firstOpen);
  }
  const typeName = lower.find((n) => n.startsWith(TYPE_PREFIX))?.slice(TYPE_PREFIX.length).trim();
  const prioName = lower.find((n) => n.startsWith(PRIORITY_PREFIX))?.slice(PRIORITY_PREFIX.length).trim();
  const split = splitIssueBody(issue.body);
  return {
    title: issue.title,
    body: split.body,
    column: col?.id ?? '',
    archived,
    type: (TYPES as string[]).includes(typeName ?? '') ? (typeName as StoryType) : 'task',
    priority: (PRIORITIES as string[]).includes(prioName ?? '') ? (prioName as Priority) : 'none',
    labels: sortLabels(names.filter((n) => !isManaged(n)).map(opts.localLabelName)),
    epic: issue.milestone ? opts.epicForMilestone(issue.milestone.number) : null,
    parent: opts.parent,
    attachments: split.attachments,
  };
}

/** Labels to put on the issue for a story. */
export function issueLabels(c: Canon, column: Column | undefined, columnLabel: string | undefined): string[] {
  const out = [...c.labels];
  if (column) out.push(columnLabel ?? statusLabel(column.name));
  if (c.type !== 'task') out.push(TYPE_PREFIX + c.type);
  if (c.priority !== 'none') out.push(PRIORITY_PREFIX + c.priority);
  if (c.archived) out.push(ARCHIVED_LABEL);
  return out;
}

/** Issue open/closed state for a story. */
export function issueState(c: Canon, column: Column | undefined): { state: 'open' | 'closed'; state_reason?: 'completed' | 'not_planned' | 'reopened' } {
  if (column?.kind === 'done') return { state: 'closed', state_reason: 'completed' };
  if (c.archived) return { state: 'closed', state_reason: 'not_planned' };
  return { state: 'open' };
}

/* --------------------------------- board.json -------------------------------- */

export interface BoardFile {
  /** `projectboard-board` in repos set up before the rename to Boardpond. */
  format: 'boardpond-board' | 'projectboard-board';
  version: 1;
  project: { name: string; key: string; color: string };
  columns: Column[];
  /** Card order by issue number. */
  order: Record<string, number>;
  /** Due dates (YYYY-MM-DD) by issue number; stories without one are left out. GitHub issues have no due date. */
  due: Record<string, string>;
  /** Epic colour and start date by milestone number (milestones have neither). */
  epics: Record<string, { color: string; startDate: string | null }>;
  /** Labels by id, so renames and deletions reach teammates (GitHub doesn't touch the issues when a label changes). */
  labels: Record<string, { name: string; color: string }>;
}

export function parseBoard(text: string): BoardFile | null {
  try {
    const b = JSON.parse(text) as Partial<BoardFile>;
    if ((b.format !== 'boardpond-board' && b.format !== 'projectboard-board') || !Array.isArray(b.columns) || !b.project) return null;
    return { format: b.format, version: 1, project: b.project, columns: b.columns, order: b.order ?? {}, due: b.due ?? {}, epics: b.epics ?? {}, labels: b.labels ?? {} };
  } catch {
    return null;
  }
}

export const boardText = (b: BoardFile) => JSON.stringify(b, null, 2) + '\n';

/* ---------------------------------- notes ----------------------------------- */

export interface NoteFile {
  id: string | null;
  title: string;
  pinned: boolean;
  body: string;
}

/** Front matter + Markdown. Values are JSON-quoted so any title round-trips. */
export function noteText(n: { id: string; title: string; pinned: boolean }, body: string): string {
  return `---\nid: ${n.id}\ntitle: ${JSON.stringify(n.title)}\npinned: ${n.pinned}\n---\n\n${body.trim()}\n`;
}

export function parseNote(text: string, fallbackTitle: string): NoteFile {
  const t = text.replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(t);
  if (!m) return { id: null, title: fallbackTitle, pinned: false, body: normBody(t) };
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const unq = (v: string | undefined) => {
    if (v == null) return undefined;
    try {
      return v.startsWith('"') ? (JSON.parse(v) as string) : v;
    } catch {
      return v;
    }
  };
  return {
    id: unq(meta.id) || null,
    title: unq(meta.title) || fallbackTitle,
    pinned: meta.pinned === 'true',
    body: normBody(t.slice(m[0].length)),
  };
}

export function slugify(s: string): string {
  const slug = s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'note';
}

/** Plain-text preview of Markdown for note lists. */
export function excerpt(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\-*+\s]+|\[[ x]\]\s/gim, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/* ----------------------------- references ---------------------------------- */
/*
 * In Boardpond, a reference to a story / epic / note is a Markdown link with a `#pb:` address
 * ([WEB-12](#pb:story/WEB-12)). On GitHub that goes nowhere, so on the way out it becomes a real link (the issue,
 * the milestone, the note's file) and on the way in it's turned back, exactly, so the text compares equal.
 */
export type RefKind = 'story' | 'epic' | 'note';

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** `#pb:` links → GitHub URLs. `url` returns null for something not on GitHub (the link is left as is). */
export function toGitHubLinks(md: string, url: (kind: RefKind, ref: string) => string | null): string {
  return md.replace(/\]\(#pb:(story|epic|note)\/([^)\s]+)\)/g, (m, kind: RefKind, ref: string) => {
    const u = url(kind, decode(ref));
    return u ? `](${u})` : m;
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GitHub URLs of this repo's issues, milestones and note files → `#pb:` links. `back` gives the reference text
 * (story key, epic name, note title), or null to leave the link alone (e.g. an issue that isn't a story).
 */
export function fromGitHubLinks(
  md: string,
  repoUrl: string,
  back: { issue(n: number): string | null; milestone(n: number): string | null; notePath(path: string): string | null },
): string {
  const base = escapeRe(repoUrl.replace(/\/$/, ''));
  const re = new RegExp(`\\[([^\\]\\n]*)\\]\\(${base}/(?:issues/(\\d+)|milestone/(\\d+)|blob/[^/\\s)]+/(${DIRS_RE}/notes/[^)\\s?#]+))\\)`, 'g');
  return md.replace(re, (m, _label: string, issue?: string, milestone?: string, notePath?: string) => {
    let kind: RefKind, ref: string | null;
    if (issue) (kind = 'story'), (ref = back.issue(Number(issue)));
    else if (milestone) (kind = 'epic'), (ref = back.milestone(Number(milestone)));
    else (kind = 'note'), (ref = back.notePath(decode(notePath!)));
    // The text becomes what this computer calls it (a teammate's copy of the project may have another key).
    return ref == null ? m : `[${ref}](#pb:${kind}/${encodeURIComponent(ref)})`;
  });
}
