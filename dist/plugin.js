// src/github.ts
var DEFAULT_API = "https://api.github.com";
var NEW_TOKEN_URL = "https://github.com/settings/tokens/new?description=Boardpond%20sync&scopes=repo";
var GitHubError = class extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
};
function parentFromIssue(i, repo) {
  if (i.parent_issue_url === void 0) return void 0;
  if (!i.parent_issue_url) return null;
  const m = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(i.parent_issue_url);
  return m && m[1].toLowerCase() === repo.toLowerCase() ? Number(m[2]) : null;
}
var utf8ToBase64 = (s) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
};
var bytesToBase64 = (bytes) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(bin);
};
var base64ToBytes = (b64) => {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};
var base64ToUtf8 = (b64) => {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
};
var enc = encodeURIComponent;
var GitHub = class {
  constructor(token, api = DEFAULT_API, timeoutMs = 3e4) {
    this.token = token;
    this.api = api;
    this.timeoutMs = timeoutMs;
  }
  /** Server time of the last response (for `since` without trusting the local clock). */
  serverDate = null;
  /** Remaining requests this hour, from the last response. */
  rateRemaining = null;
  rateReset = null;
  /** ETag cache for GETs: GitHub doesn't count "304 Not Modified" answers against the rate limit. */
  etags = /* @__PURE__ */ new Map();
  /** GitHub's clock if we've heard from it, else ours. */
  now() {
    return this.serverDate ?? Date.now();
  }
  async request(method, path, body, opts = {}) {
    const url = path.startsWith("http") ? path : this.api + path;
    let res;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      res = await fetch(url, {
        signal: abort.signal,
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...body !== void 0 ? { "Content-Type": "application/json" } : {},
          ...method === "GET" && this.etags.has(url) ? { "If-None-Match": this.etags.get(url).etag } : {}
        },
        body: body !== void 0 ? JSON.stringify(body) : void 0,
        cache: "no-store"
      });
    } catch {
      throw new GitHubError(abort.signal.aborted ? "GitHub took too long to answer. Press Sync to try again." : "Can't reach GitHub. Check your internet connection.", 0);
    } finally {
      clearTimeout(timer);
    }
    const date = res.headers.get("date");
    if (date) this.serverDate = Date.parse(date);
    const rem = res.headers.get("x-ratelimit-remaining");
    if (rem != null) this.rateRemaining = Number(rem);
    const reset = res.headers.get("x-ratelimit-reset");
    if (reset != null) this.rateReset = Number(reset) * 1e3;
    if (res.status === 304 && this.etags.has(url)) {
      const hit = this.etags.get(url);
      return { data: hit.text ? safeJson(hit.text) : null, headers: hit.headers };
    }
    if (res.status === 404 && opts.allow404) return { data: null, headers: res.headers };
    if (res.status === 204) return { data: null, headers: res.headers };
    const text = await res.text();
    const json = text ? safeJson(text) : null;
    const etag = res.headers.get("etag");
    if (method === "GET" && res.ok && etag) this.etags.set(url, { etag, text, headers: res.headers });
    if (method !== "GET") this.etags.clear();
    if (!res.ok) {
      const msg = json?.message ?? res.statusText;
      if (res.status === 401) throw new GitHubError("GitHub rejected the token (expired or revoked). Connect again with a new token.", 401, json);
      if ((res.status === 403 || res.status === 429) && this.rateRemaining === 0)
        throw new GitHubError(`GitHub rate limit reached; try again after ${new Date(this.rateReset ?? Date.now()).toLocaleTimeString()}.`, 429, json);
      throw new GitHubError(`GitHub: ${msg} (${res.status})`, res.status, json);
    }
    return { data: json, headers: res.headers };
  }
  /** GET every page of a list endpoint. */
  async all(path, max = 5e3) {
    const out = [];
    let next = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    while (next && out.length < max) {
      const { data, headers } = await this.request("GET", next);
      out.push(...data ?? []);
      next = /<([^>]+)>;\s*rel="next"/.exec(headers.get("link") ?? "")?.[1] ?? null;
    }
    return out;
  }
  /* ---------------------------------- account --------------------------------- */
  async user() {
    return (await this.request("GET", "/user")).data;
  }
  async orgs() {
    return this.all("/user/orgs");
  }
  async repos() {
    return this.all("/user/repos?sort=updated&affiliation=owner,collaborator,organization_member", 1e3);
  }
  async repo(full) {
    return (await this.request("GET", `/repos/${full}`)).data;
  }
  async createRepo(owner, name, description) {
    const body = { name, description, private: true, auto_init: true, has_issues: true };
    const path = owner ? `/orgs/${enc(owner)}/repos` : "/user/repos";
    return (await this.request("POST", path, body)).data;
  }
  /* ---------------------------------- issues ---------------------------------- */
  async issuesSince(repo, since) {
    const q = `/repos/${repo}/issues?state=all&sort=updated&direction=asc${since ? `&since=${enc(since)}` : ""}`;
    return (await this.all(q, 2e4)).filter((i) => !i.pull_request);
  }
  async createIssue(repo, body) {
    return (await this.request("POST", `/repos/${repo}/issues`, body)).data;
  }
  async updateIssue(repo, n, patch) {
    return (await this.request("PATCH", `/repos/${repo}/issues/${n}`, patch)).data;
  }
  /** Parent issue number of a sub-issue (null when it has none, or the parent is in another repo). */
  async parentOf(repo, n) {
    const { data } = await this.request(
      "GET",
      `/repos/${repo}/issues/${n}/parent`,
      void 0,
      { allow404: true }
    );
    if (!data) return null;
    const sameRepo = data.html_url ? data.html_url.toLowerCase().includes(`/${repo.toLowerCase()}/issues/`) : true;
    return sameRepo ? data.number : null;
  }
  async addSubIssue(repo, parent, childId) {
    await this.request("POST", `/repos/${repo}/issues/${parent}/sub_issues`, { sub_issue_id: childId, replace_parent: true });
  }
  async removeSubIssue(repo, parent, childId) {
    await this.request("DELETE", `/repos/${repo}/issues/${parent}/sub_issue`, { sub_issue_id: childId }, { allow404: true });
  }
  /* ----------------------------- labels & milestones ---------------------------- */
  async labels(repo) {
    return this.all(`/repos/${repo}/labels`);
  }
  async createLabel(repo, name, color, description = "") {
    try {
      return (await this.request("POST", `/repos/${repo}/labels`, { name, color: color.replace("#", ""), description })).data;
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 422)) throw e;
      return null;
    }
  }
  async label(repo, name) {
    return (await this.request("GET", `/repos/${repo}/labels/${enc(name)}`, void 0, { allow404: true })).data;
  }
  async updateLabel(repo, name, patch) {
    const body = { ...patch, ...patch.color ? { color: patch.color.replace("#", "") } : {} };
    try {
      await this.request("PATCH", `/repos/${repo}/labels/${enc(name)}`, body);
      return true;
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) return false;
      throw e;
    }
  }
  async deleteLabel(repo, name) {
    await this.request("DELETE", `/repos/${repo}/labels/${enc(name)}`, void 0, { allow404: true });
  }
  async milestones(repo) {
    return this.all(`/repos/${repo}/milestones?state=all`);
  }
  async createMilestone(repo, m) {
    return (await this.request("POST", `/repos/${repo}/milestones`, m)).data;
  }
  async updateMilestone(repo, n, m) {
    return (await this.request("PATCH", `/repos/${repo}/milestones/${n}`, m)).data;
  }
  async deleteMilestone(repo, n) {
    await this.request("DELETE", `/repos/${repo}/milestones/${n}`, void 0, { allow404: true });
  }
  /* ---------------------------------- files ----------------------------------- */
  /** The commit a branch points to, or null for an empty repository. */
  async head(repo, branch) {
    try {
      const { data } = await this.request("GET", `/repos/${repo}/git/ref/heads/${enc(branch)}`, void 0, { allow404: true });
      return data?.object?.sha ?? null;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 409) return null;
      throw e;
    }
  }
  /** Files in a folder, at a commit (`ref`) or on the default branch. */
  async listDir(repo, path, ref) {
    const { data } = await this.request("GET", `/repos/${repo}/contents/${path}${ref ? `?ref=${ref}` : ""}`, void 0, { allow404: true });
    return Array.isArray(data) ? data.filter((f) => f.type === "file") : [];
  }
  async readFile(repo, path, ref) {
    const { data } = await this.request("GET", `/repos/${repo}/contents/${path}${ref ? `?ref=${ref}` : ""}`, void 0, { allow404: true });
    if (!data || Array.isArray(data) || data.type !== "file") return null;
    return { text: data.content ? base64ToUtf8(data.content) : "", sha: data.sha };
  }
  /** A file's bytes. Files over 1 MB come without content from the contents API: read them as a git blob. */
  async readBinary(repo, path, ref) {
    const p = path.split("/").map(enc).join("/");
    const { data } = await this.request("GET", `/repos/${repo}/contents/${p}${ref ? `?ref=${ref}` : ""}`, void 0, { allow404: true });
    if (!data || Array.isArray(data) || data.type !== "file") return null;
    if (data.content) return base64ToBytes(data.content);
    const blob = await this.request("GET", `/repos/${repo}/git/blobs/${data.sha}`);
    return base64ToBytes(blob.data.content);
  }
  /** Create or update a file. `sha` must be the current one when updating; GitHub refuses (409) if it changed. */
  async writeFile(repo, path, text, message, sha) {
    const { data } = await this.request("PUT", `/repos/${repo}/contents/${path}`, {
      message,
      content: utf8ToBase64(text),
      ...sha ? { sha } : {}
    });
    return data.content.sha;
  }
  async deleteFile(repo, path, sha, message) {
    await this.request("DELETE", `/repos/${repo}/contents/${path}`, { message, sha }, { allow404: true });
  }
  /* --------------------------------- GraphQL ---------------------------------- */
  /** GraphQL endpoint for this API base (api.github.com → /graphql; GitHub Enterprise /api/v3 → /api/graphql). */
  graphqlUrl() {
    return /\/api\/v3\/?$/.test(this.api) ? this.api.replace(/\/api\/v3\/?$/, "/api/graphql") : `${this.api.replace(/\/$/, "")}/graphql`;
  }
  /**
   * One GraphQL request. Several mutations in one document run one after the other; one that fails doesn't
   * stop the others, so the answer has both `data` (per alias, null where it failed) and `errors`.
   */
  async graphql(query, variables = {}) {
    const { data } = await this.request("POST", this.graphqlUrl(), { query, variables });
    const errors = data?.errors ?? [];
    if (!data?.data && errors.length) {
      const msg = errors.map((e) => e.message).join("; ");
      throw new GitHubError(`GitHub: ${msg}`, /rate limit/i.test(msg) ? 429 : 400, errors);
    }
    return { data: data?.data ?? null, errors };
  }
};
async function gitBlobSha(content) {
  const body = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}

// src/merge.ts
function same(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return a == b;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b;
    return a.length === bb.length && a.every((x, i) => same(x, bb[i]));
  }
  const ka = Object.keys(a).filter((k) => a[k] !== void 0);
  const kb = Object.keys(b).filter((k) => b[k] !== void 0);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => same(a[k], b[k]));
}
function pick(base, local, remote, prefer) {
  if (same(local, remote)) return { value: local, from: "both" };
  if (base !== void 0 && same(remote, base)) return { value: local, from: "local" };
  if (base !== void 0 && same(local, base)) return { value: remote, from: "remote" };
  return prefer === "local" ? { value: local, from: "local" } : { value: remote, from: "remote" };
}
function mergeMap(base = {}, local = {}, remote = {}, prefer) {
  const out = {};
  for (const k of /* @__PURE__ */ new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const b = base[k], l = local[k], r = remote[k];
    const inB = k in base, inL = k in local, inR = k in remote;
    if (inL && inR) out[k] = pick(inB ? b : void 0, l, r, prefer).value;
    else if (inL && !inR) {
      if (!inB || !same(l, b)) out[k] = l;
    } else if (inR && !inL) {
      if (!inB || !same(r, b)) out[k] = r;
    }
  }
  return out;
}
var MAX_CELLS = 4e6;
function hunks(base, other) {
  let pre = 0;
  while (pre < base.length && pre < other.length && base[pre] === other[pre]) pre++;
  let suf = 0;
  while (suf < base.length - pre && suf < other.length - pre && base[base.length - 1 - suf] === other[other.length - 1 - suf]) suf++;
  const a = base.slice(pre, base.length - suf);
  const b = other.slice(pre, other.length - suf);
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) return null;
  const n = a.length, m = b.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i2 = n - 1; i2 >= 0; i2--)
    for (let j2 = m - 1; j2 >= 0; j2--) t[i2 * w + j2] = a[i2] === b[j2] ? t[(i2 + 1) * w + j2 + 1] + 1 : Math.max(t[(i2 + 1) * w + j2], t[i2 * w + j2 + 1]);
  const out = [];
  let i = 0, j = 0;
  let cur = null;
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i === n || t[i * w + j + 1] >= t[(i + 1) * w + j])) {
      cur ??= { start: pre + i, end: pre + i, lines: [] };
      cur.lines.push(b[j++]);
    } else {
      cur ??= { start: pre + i, end: pre + i, lines: [] };
      i++;
      cur.end = pre + i;
    }
  }
  flush();
  return out;
}
function mergeText(base, local, remote) {
  if (local === remote) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };
  if (remote === base) return { text: local, conflict: false };
  const B = base.split("\n");
  const hl = hunks(B, local.split("\n"));
  const hr = hunks(B, remote.split("\n"));
  if (!hl || !hr) return { text: remote, conflict: true };
  const all = [...hl.map((h2) => ({ ...h2, side: "l" })), ...hr.map((h2) => ({ ...h2, side: "r" }))].sort(
    (x, y) => x.start - y.start || x.end - y.end
  );
  const out = [];
  let pos = 0;
  let prev = null;
  for (const h2 of all) {
    if (prev && h2.side !== prev.side && h2.start <= prev.end) {
      if (h2.start === prev.start && h2.end === prev.end && same(h2.lines, prev.lines)) continue;
      return { text: remote, conflict: true };
    }
    out.push(...B.slice(pos, h2.start), ...h2.lines);
    pos = h2.end;
    prev = h2;
  }
  out.push(...B.slice(pos));
  return { text: out.join("\n"), conflict: false };
}

// src/model.ts
var DATA_DIR = ".boardpond";
var LEGACY_DATA_DIR = ".projectboard";
var repoPaths = (root = DATA_DIR) => ({ root, board: `${root}/board.json`, notes: `${root}/notes`, attachments: `${root}/attachments` });
var DIRS_RE = "\\.(?:boardpond|projectboard)";
var BOARD_PATH = repoPaths().board;
var LEGACY_BOARD_PATH = repoPaths(LEGACY_DATA_DIR).board;
var STATUS_PREFIX = "status: ";
var TYPE_PREFIX = "type: ";
var PRIORITY_PREFIX = "priority: ";
var ARCHIVED_LABEL = "archived";
var DELETED_LABEL = "deleted in Boardpond";
var LEGACY_DELETED_LABEL = "deleted in Boardpond";
var isDeletedLabel = (name) => [DELETED_LABEL, LEGACY_DELETED_LABEL].some((l) => l.toLowerCase() === name.toLowerCase());
var TYPES = ["task", "bug", "feature", "improvement"];
var PRIORITIES = ["none", "low", "medium", "high", "urgent"];
var MANAGED_COLORS = {
  "kind:backlog": "c5c9d0",
  "kind:todo": "d0d7de",
  "kind:doing": "f5a524",
  "kind:done": "30a46c",
  "type: bug": "e5484d",
  "type: feature": "8e4ec6",
  "type: improvement": "12a594",
  "priority: low": "b0b7c3",
  "priority: medium": "f5a524",
  "priority: high": "f76b15",
  "priority: urgent": "e5484d",
  [ARCHIVED_LABEL]: "8b949e",
  [DELETED_LABEL]: "b31d28"
};
var isManaged = (name) => {
  const n = name.toLowerCase();
  return n.startsWith(STATUS_PREFIX) || n.startsWith(TYPE_PREFIX) || n.startsWith(PRIORITY_PREFIX) || n === ARCHIVED_LABEL || isDeletedLabel(n);
};
var statusLabel = (columnName) => STATUS_PREFIX + columnName;
var CANON_FIELDS = ["title", "body", "column", "archived", "type", "priority", "labels", "epic", "parent", "attachments"];
var ATTACHMENTS_MARK = "<!-- boardpond:attachments (generated, edits here are replaced) -->";
var MARK_RE = /\n*<!-- (?:boardpond|projectboard):attachments[^>]*-->[\s\S]*$/;
var repoFileName = (name) => name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").replace(/^\.+/, "").slice(0, 120) || "file";
var attachmentKey = (a) => `${a.id.replace(/[^a-z0-9-]/gi, "")}/${repoFileName(a.name)}`;
function parseAttachmentKey(key) {
  const i = key.indexOf("/");
  return i < 0 ? { id: key, name: key } : { id: key.slice(0, i), name: key.slice(i + 1) };
}
var attachmentPath = (id, name, root = DATA_DIR) => `${repoPaths(root).attachments}/${id.replace(/[^a-z0-9-]/gi, "")}/${repoFileName(name)}`;
var IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
function issueBody(body, attachments, fileUrl, root = DATA_DIR) {
  if (!attachments.length) return body;
  const lines = attachments.map((key) => {
    const { id, name } = parseAttachmentKey(key);
    const url = fileUrl(attachmentPath(id, name, root));
    const label = name.replace(/[[\]]/g, "");
    return IMAGE_EXT.test(name) ? `![${label}](${url})` : `- \u{1F4CE} [${label}](${url})`;
  });
  return `${body}${body ? "\n\n" : ""}${ATTACHMENTS_MARK}
---
**Attachments**

${lines.join("\n\n")}`;
}
function splitIssueBody(raw) {
  const text = (raw ?? "").replace(/\r\n?/g, "\n");
  const m = MARK_RE.exec(text);
  if (!m) return { body: normBody(text), attachments: [] };
  const attachments = [];
  const re = new RegExp(`${DIRS_RE}/attachments/([a-z0-9-]+)/([^)?#\\s]+)`, "gi");
  for (const hit of m[0].matchAll(re)) {
    let name = hit[2];
    try {
      name = decodeURIComponent(name);
    } catch {
    }
    const key = `${hit[1]}/${name}`;
    if (!attachments.includes(key)) attachments.push(key);
  }
  return { body: normBody(text.slice(0, m.index)), attachments };
}
var normBody = (s) => (s ?? "").replace(/\r\n?/g, "\n").trim();
var sortLabels = (names) => [...new Set(names)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
var labelNames = (i) => i.labels.map((l) => typeof l === "string" ? l : l.name);
function remoteCanon(issue, opts) {
  const names = labelNames(issue);
  const lower = names.map((n) => n.toLowerCase());
  const statusName = names.find((n) => n.toLowerCase().startsWith(STATUS_PREFIX));
  let col = statusName ? opts.columnForLabel(statusName) : void 0;
  const firstOf = (k) => opts.columns.find((c) => c.kind === k);
  const firstOpen = firstOf("todo") ?? opts.columns.find((c) => c.kind !== "done") ?? opts.columns[0];
  const notPlanned = issue.state === "closed" && issue.state_reason === "not_planned";
  const archived = lower.includes(ARCHIVED_LABEL) || notPlanned;
  if (issue.state === "open") {
    if (!col || col.kind === "done") col = archived ? col ?? firstOpen : firstOpen;
  } else if (notPlanned) {
    col ??= firstOpen;
  } else if (!col || col.kind !== "done") {
    col = archived && col ? col : firstOf("done") ?? col ?? firstOpen;
  }
  const typeName = lower.find((n) => n.startsWith(TYPE_PREFIX))?.slice(TYPE_PREFIX.length).trim();
  const prioName = lower.find((n) => n.startsWith(PRIORITY_PREFIX))?.slice(PRIORITY_PREFIX.length).trim();
  const split = splitIssueBody(issue.body);
  return {
    title: issue.title,
    body: split.body,
    column: col?.id ?? "",
    archived,
    type: TYPES.includes(typeName ?? "") ? typeName : "task",
    priority: PRIORITIES.includes(prioName ?? "") ? prioName : "none",
    labels: sortLabels(names.filter((n) => !isManaged(n)).map(opts.localLabelName)),
    epic: issue.milestone ? opts.epicForMilestone(issue.milestone.number) : null,
    parent: opts.parent,
    attachments: split.attachments
  };
}
function issueLabels(c, column, columnLabel) {
  const out = [...c.labels];
  if (column) out.push(columnLabel ?? statusLabel(column.name));
  if (c.type !== "task") out.push(TYPE_PREFIX + c.type);
  if (c.priority !== "none") out.push(PRIORITY_PREFIX + c.priority);
  if (c.archived) out.push(ARCHIVED_LABEL);
  return out;
}
function issueState(c, column) {
  if (column?.kind === "done") return { state: "closed", state_reason: "completed" };
  if (c.archived) return { state: "closed", state_reason: "not_planned" };
  return { state: "open" };
}
function parseBoard(text) {
  try {
    const b = JSON.parse(text);
    if (b.format !== "boardpond-board" && b.format !== "projectboard-board" || !Array.isArray(b.columns) || !b.project) return null;
    return { format: b.format, version: 1, project: b.project, columns: b.columns, order: b.order ?? {}, due: b.due ?? {}, epics: b.epics ?? {}, labels: b.labels ?? {} };
  } catch {
    return null;
  }
}
var boardText = (b) => JSON.stringify(b, null, 2) + "\n";
function noteText(n, body) {
  return `---
id: ${n.id}
title: ${JSON.stringify(n.title)}
pinned: ${n.pinned}
---

${body.trim()}
`;
}
function parseNote(text, fallbackTitle) {
  const t = text.replace(/\r\n?/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(t);
  if (!m) return { id: null, title: fallbackTitle, pinned: false, body: normBody(t) };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  const unq = (v) => {
    if (v == null) return void 0;
    try {
      return v.startsWith('"') ? JSON.parse(v) : v;
    } catch {
      return v;
    }
  };
  return {
    id: unq(meta.id) || null,
    title: unq(meta.title) || fallbackTitle,
    pinned: meta.pinned === "true",
    body: normBody(t.slice(m[0].length))
  };
}
function slugify(s) {
  const slug = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || "note";
}
function excerpt(md) {
  return md.replace(/```[\s\S]*?```/g, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^[#>\-*+\s]+|\[[ x]\]\s/gim, "").replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
}
var decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
function toGitHubLinks(md, url) {
  return md.replace(/\]\(#pb:(story|epic|note)\/([^)\s]+)\)/g, (m, kind, ref) => {
    const u = url(kind, decode(ref));
    return u ? `](${u})` : m;
  });
}
var escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function fromGitHubLinks(md, repoUrl, back) {
  const base = escapeRe(repoUrl.replace(/\/$/, ""));
  const re = new RegExp(`\\[([^\\]\\n]*)\\]\\(${base}/(?:issues/(\\d+)|milestone/(\\d+)|blob/[^/\\s)]+/(${DIRS_RE}/notes/[^)\\s?#]+))\\)`, "g");
  return md.replace(re, (m, _label, issue, milestone, notePath) => {
    let kind, ref;
    if (issue) kind = "story", ref = back.issue(Number(issue));
    else if (milestone) kind = "epic", ref = back.milestone(Number(milestone));
    else kind = "note", ref = back.notePath(decode(notePath));
    return ref == null ? m : `[${ref}](#pb:${kind}/${encodeURIComponent(ref)})`;
  });
}

// src/engine.ts
var stateKey = (st) => st.state === "open" ? "open" : st.state_reason === "not_planned" ? "closed:not_planned" : "closed:completed";
var MAX_SYNCED_ATTACHMENT = 25 * 1024 * 1024;
var syncable = (a) => !(a.size > MAX_SYNCED_ATTACHMENT);
var MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif", bmp: "image/bmp", pdf: "application/pdf", txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv", zip: "application/zip", mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg" };
var mimeOf = (name) => MIME[(/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase()] ?? "";
var unresolvedRefs = (md) => (md.match(/\]\(#pb:/g) ?? []).length;
var stateKeyOf = (i) => i.state === "open" ? "open" : i.state_reason === "not_planned" ? "closed:not_planned" : "closed:completed";
function newLink(projectId, repo, repoUrl, importMode) {
  return {
    projectId,
    repo,
    repoUrl,
    importMode,
    linkedAt: (/* @__PURE__ */ new Date()).toISOString(),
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
    notices: []
  };
}
var uid = () => crypto.randomUUID();
var now = () => Date.now();
var pendingTotal = (p) => p.stories + p.epics + p.labels + p.notes + p.board;
var LinkSync = class {
  constructor(ctx, gh, link, persist, me = null) {
    this.ctx = ctx;
    this.gh = gh;
    this.link = link;
    this.persist = persist;
    this.me = me;
    for (const b of Object.values(link.issues)) b.canon.attachments ??= [];
  }
  repoLabels = /* @__PURE__ */ new Map();
  /** GraphQL ids of milestones, by number. */
  milestoneNodes = /* @__PURE__ */ new Map();
  /** The commit the files were read at (the commit we build on). */
  head = null;
  /** Where our files are in the repo. */
  get paths() {
    return repoPaths(this.link.root ?? DATA_DIR);
  }
  /**
   * Which folder this repo uses, decided once per link: links made before the rename to Boardpond, and repos
   * that already have `.projectboard/board.json`, keep `.projectboard`. Everything else gets `.boardpond`.
   */
  async detectRoot() {
    if (this.link.root) return;
    if (this.link.boardSha || this.link.board) {
      this.link.root = LEGACY_DATA_DIR;
      return;
    }
    const has = async (root) => !!await this.gh.readFile(this.link.repo, repoPaths(root).board);
    this.link.root = !await has(DATA_DIR) && await has(LEGACY_DATA_DIR) ? LEGACY_DATA_DIR : DATA_DIR;
  }
  /** Attachment files to download (teammates' new attachments). */
  toFetch = /* @__PURE__ */ new Set();
  stats = { pulled: 0, pushed: 0, created: 0, notes: 0 };
  /* --------------------------------- store ---------------------------------- */
  get data() {
    return this.ctx.app.store.getState().data;
  }
  project() {
    const p = this.data.projects.find((x) => x.id === this.link.projectId);
    if (!p) throw new Error("The project was deleted in Boardpond. Disconnect it here.");
    return p;
  }
  mutate(fn) {
    this.ctx.app.store.setState((s) => ({ data: fn(s.data) }));
  }
  stories() {
    return this.data.stories.filter((s) => s.projectId === this.link.projectId);
  }
  patchStory(id, patch) {
    this.mutate((d) => ({ ...d, stories: d.stories.map((s) => s.id === id ? { ...s, ...patch } : s) }));
  }
  patchProject(patch) {
    this.mutate((d) => ({ ...d, projects: d.projects.map((p) => p.id === this.link.projectId ? { ...p, ...patch, updatedAt: now() } : p) }));
  }
  notice(msg) {
    this.link.notices = [msg, ...this.link.notices].slice(0, 20);
  }
  /* ----------------------------------- run ---------------------------------- */
  async run() {
    this.project();
    if (!this.ctx.markdown) throw new Error("This plugin needs a newer Boardpond. Update the app.");
    await this.repoInfo();
    await this.detectRoot();
    this.head = await this.gh.head(this.link.repo, this.link.branch);
    await this.pullBoard();
    await this.syncLabels();
    await this.syncMilestones();
    await this.pullIssues();
    await this.fetchAttachments();
    await this.pullNotes();
    await this.push();
    this.link.lastSync = now();
    this.link.error = null;
    await this.persist();
    return this.stats;
  }
  /** The repo's GraphQL id and default branch (asked once, then remembered). */
  async repoInfo() {
    if (this.link.branch && this.link.repoNodeId) return;
    const r = await this.gh.repo(this.link.repo);
    this.link.branch = r.default_branch || "main";
    if (r.node_id) this.link.repoNodeId = r.node_id;
  }
  baseOf(i, canon) {
    return { canon, id: i.id, nodeId: i.node_id, state: stateKeyOf(i), updatedAt: i.updated_at, url: i.html_url };
  }
  /* ------------------------------ what's waiting ------------------------------ */
  /**
   * Changes made here that the next sync would send, by kind. No network: compares the app with what was last
   * synced, exactly as the push steps do, so it drops to zero after a sync. Read-only links send nothing.
   */
  pending() {
    const out = { stories: 0, epics: 0, labels: 0, notes: 0, board: 0 };
    if (this.link.readOnly || !this.data.projects.some((p2) => p2.id === this.link.projectId)) return out;
    const p = this.project();
    for (const l of p.labels) {
      const prev = this.link.labels[l.id];
      if (!prev || prev.name !== l.name || prev.color !== l.color) out.labels++;
    }
    for (const id of Object.keys(this.link.labels)) if (!p.labels.some((l) => l.id === id)) out.labels++;
    const epics = this.data.epics.filter((e) => e.projectId === p.id);
    for (const e of epics) {
      const base = this.link.milestones[e.id];
      if (!base || !same(this.epicRecord(e), { title: base.title, description: base.description, due: base.due })) out.epics++;
    }
    for (const eid of Object.keys(this.link.milestones)) if (!this.data.epics.some((e) => e.id === eid)) out.epics++;
    const stories = this.stories();
    for (const st of stories) {
      const n = this.link.storyIssue[st.id];
      const base = n ? this.link.issues[n] : void 0;
      if (!base) out.stories++;
      else {
        const L = this.localCanon(st);
        const want = stateKey(issueState(L, p.columns.find((c) => c.id === L.column)));
        if (!same(L, base.canon) || base.state && base.state !== want || this.relink(L, base)) out.stories++;
      }
    }
    const ids = new Set(stories.map((x) => x.id));
    for (const sid of Object.keys(this.link.storyIssue)) if (!ids.has(sid)) out.stories++;
    if (!this.link.boardSha || !this.link.board || !same(this.localBoard(), this.link.board)) out.board = 1;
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
  async checkRemote() {
    await this.detectRoot();
    const repo = this.link.repo;
    let count = 0;
    const issues = await this.gh.issuesSince(repo, this.link.since);
    for (const i of issues) {
      if (this.link.tombstones.includes(i.number)) continue;
      const base = this.link.issues[String(i.number)];
      if (!base) {
        const orphan = Object.values(this.link.pending ?? {}).some((x) => x.title === i.title);
        if (orphan || this.importable(i) || labelNames(i).some(isDeletedLabel)) count++;
        continue;
      }
      const known = parentFromIssue(i, repo);
      if (!same(this.remoteCanon(i, known === void 0 ? base.canon.parent : known), base.canon)) count++;
    }
    const ms = await this.gh.milestones(repo);
    const bases = new Map(Object.values(this.link.milestones).map((m) => [m.number, m]));
    for (const m of ms) {
      const b = bases.get(m.number);
      const R = { title: m.title, description: this.fromGitHub(normBody(m.description)), due: m.due_on ? m.due_on.slice(0, 10) : null };
      if (!b || !same(R, { title: b.title, description: b.description, due: b.due })) count++;
    }
    const numbers = new Set(ms.map((m) => m.number));
    for (const b of bases.values()) if (!numbers.has(b.number)) count++;
    const board = await this.gh.readFile(repo, this.paths.board);
    if (board && board.sha !== this.link.boardSha) count++;
    const files = (await this.gh.listDir(repo, this.paths.notes)).filter((f) => f.name.endsWith(".md"));
    const byPath = new Map(Object.values(this.link.notes).map((b) => [b.path, b]));
    for (const f of files) if (byPath.get(f.path)?.sha !== f.sha) count++;
    const paths = new Set(files.map((f) => f.path));
    for (const b of byPath.values()) if (!paths.has(b.path)) count++;
    return count;
  }
  /* ------------------------------- board.json -------------------------------- */
  localBoard() {
    const p = this.project();
    const order = {};
    const due = {};
    for (const s of this.stories()) {
      const n = this.link.storyIssue[s.id];
      if (n) order[n] = s.order;
      if (n && s.dueDate) due[n] = s.dueDate;
    }
    const epics = {};
    for (const e of this.data.epics.filter((x) => x.projectId === p.id)) {
      const m = this.link.milestones[e.id];
      if (m) epics[m.number] = { color: e.color, startDate: e.startDate };
    }
    return {
      format: this.paths.root === LEGACY_DATA_DIR ? "projectboard-board" : "boardpond-board",
      version: 1,
      project: { name: p.name, key: this.link.sharedKey && this.link.sharedKey !== p.key ? this.link.sharedKey : p.key, color: p.color },
      columns: p.columns.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
      order,
      due,
      epics,
      labels: Object.fromEntries(p.labels.map((l) => [l.id, { name: l.name, color: l.color }]))
    };
  }
  async pullBoard() {
    const file = await this.gh.readFile(this.link.repo, this.paths.board, this.head ?? void 0);
    if (!file) return;
    if (file.sha === this.link.boardSha) return;
    const remote = parseBoard(file.text);
    if (!remote) {
      this.notice(`${this.paths.board} in the repo is not valid; it will be rewritten.`);
      this.link.boardSha = file.sha;
      return;
    }
    const base = this.link.board ?? void 0;
    const local = this.localBoard();
    const prefer = "remote";
    const merged = {
      ...local,
      project: pick(base?.project, local.project, remote.project, prefer).value,
      columns: pick(base?.columns, local.columns, remote.columns, prefer).value,
      order: mergeMap(base?.order, local.order, remote.order, prefer),
      due: mergeMap(base?.due, local.due, remote.due, prefer),
      epics: mergeMap(base?.epics, local.epics, remote.epics, prefer),
      labels: mergeMap(base?.labels, local.labels, remote.labels, prefer)
    };
    this.applyBoard(merged, local);
    this.link.board = remote;
    this.link.boardSha = file.sha;
  }
  applyBoard(b, local) {
    const p = this.project();
    const keyTaken = this.data.projects.some((x) => x.id !== p.id && x.key === b.project.key);
    const proj = {};
    if (b.project.name !== p.name) proj.name = b.project.name;
    if (b.project.color !== p.color) proj.color = b.project.color;
    if (b.project.key !== p.key && /^[A-Z][A-Z0-9]{0,9}$/.test(b.project.key)) {
      if (keyTaken) this.link.sharedKey = b.project.key;
      else {
        proj.key = b.project.key;
        delete this.link.sharedKey;
      }
    } else if (b.project.key === p.key) delete this.link.sharedKey;
    if (!same(b.columns, local.columns) && b.columns.length) {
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
    const byIssue = this.issueToStory();
    for (const [n, order] of Object.entries(b.order)) {
      const sid = byIssue.get(Number(n));
      const s = sid ? this.stories().find((x) => x.id === sid) : void 0;
      if (s && s.order !== order) this.patchStory(s.id, { order });
    }
    for (const s of this.stories()) {
      const n = this.link.storyIssue[s.id];
      if (!n) continue;
      const want = b.due[n] ?? null;
      if ((s.dueDate ?? null) !== want) this.patchStory(s.id, { dueDate: want });
    }
    const epicByMilestone = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [String(m.number), eid]));
    for (const [n, v] of Object.entries(b.epics)) {
      const eid = epicByMilestone.get(n);
      const e = eid ? this.data.epics.find((x) => x.id === eid) : void 0;
      if (e && (e.color !== v.color || e.startDate !== v.startDate))
        this.mutate((d) => ({ ...d, epics: d.epics.map((x) => x.id === e.id ? { ...x, color: v.color, startDate: v.startDate } : x) }));
    }
  }
  /** Labels from board.json: same ids everywhere; renames and deletions carry over. */
  applyLabels(want) {
    const p = this.project();
    let labels = [...p.labels];
    const remap = /* @__PURE__ */ new Map();
    for (const [id, v] of Object.entries(want)) {
      const mine = labels.find((l) => l.id === id);
      if (mine) {
        if (mine.name !== v.name) this.renameInBases(mine.name, v.name);
        labels = labels.map((l) => l.id === id ? { ...l, name: v.name, color: v.color } : l);
        continue;
      }
      const twin = labels.find((l) => l.name.toLowerCase() === v.name.toLowerCase() && !(l.id in want));
      if (twin) {
        remap.set(twin.id, id);
        labels = labels.map((l) => l.id === twin.id ? { id, name: v.name, color: v.color } : l);
        if (this.link.labels[twin.id]) {
          this.link.labels[id] = this.link.labels[twin.id];
          delete this.link.labels[twin.id];
        }
      } else {
        labels.push({ id, name: v.name, color: v.color });
        this.link.labels[id] = { name: v.name, color: v.color };
      }
    }
    const base = this.link.board?.labels ?? {};
    const gone = labels.filter((l) => !(l.id in want) && l.id in base).map((l) => l.id);
    for (const id of gone) {
      this.dropFromBases(labels.find((l) => l.id === id).name);
      delete this.link.labels[id];
    }
    labels = labels.filter((l) => !gone.includes(l.id));
    this.patchProject({ labels });
    if (remap.size || gone.length)
      this.mutate((d) => ({
        ...d,
        stories: d.stories.map(
          (s) => s.projectId === p.id && s.labelIds.some((x) => remap.has(x) || gone.includes(x)) ? { ...s, labelIds: s.labelIds.map((x) => remap.get(x) ?? x).filter((x) => !gone.includes(x)) } : s
        )
      }));
  }
  /** A label renamed on GitHub renames it on every issue without touching them: keep our memory in step. */
  renameInBases(from, to) {
    for (const b of Object.values(this.link.issues))
      if (b.canon.labels.some((l) => l.toLowerCase() === from.toLowerCase()))
        b.canon = { ...b.canon, labels: sortLabels(b.canon.labels.map((l) => l.toLowerCase() === from.toLowerCase() ? to : l)) };
  }
  dropFromBases(name) {
    for (const b of Object.values(this.link.issues))
      if (b.canon.labels.some((l) => l.toLowerCase() === name.toLowerCase())) b.canon = { ...b.canon, labels: b.canon.labels.filter((l) => l.toLowerCase() !== name.toLowerCase()) };
  }
  /* --------------------------------- labels --------------------------------- */
  async loadRepoLabels() {
    this.repoLabels = new Map((await this.gh.labels(this.link.repo)).map((l) => [l.name.toLowerCase(), l]));
  }
  async ensureLabel(name, color) {
    if (this.repoLabels.has(name.toLowerCase())) return;
    const made = await this.gh.createLabel(this.link.repo, name, color) ?? await this.gh.label(this.link.repo, name);
    this.repoLabels.set(name.toLowerCase(), made ?? { name, color });
  }
  /** GraphQL id of a repo label (looked up if we don't have it). */
  async labelNode(name) {
    const hit = this.repoLabels.get(name.toLowerCase());
    if (hit?.node_id) return hit.node_id;
    const l = await this.gh.label(this.link.repo, name);
    if (l) this.repoLabels.set(name.toLowerCase(), l);
    return l?.node_id ?? null;
  }
  async syncLabels() {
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
    for (const [name, color] of Object.entries(MANAGED_COLORS)) if (!name.startsWith("kind:")) await this.ensureLabel(name, color);
    for (const c of p.columns) {
      const want = statusLabel(c.name);
      const prev = this.link.columnLabels[c.id];
      if (prev && prev !== want && this.repoLabels.has(prev.toLowerCase()) && !this.repoLabels.has(want.toLowerCase())) {
        if (await this.gh.updateLabel(repo, prev, { new_name: want })) {
          const l = this.repoLabels.get(prev.toLowerCase());
          this.repoLabels.delete(prev.toLowerCase());
          this.repoLabels.set(want.toLowerCase(), { ...l, name: want });
        }
      }
      await this.ensureLabel(want, MANAGED_COLORS[`kind:${c.kind}`] ?? "d0d7de");
      this.link.columnLabels[c.id] = want;
    }
  }
  columnForLabel = (name) => {
    const p = this.project();
    const lower = name.toLowerCase();
    const byLabel = Object.entries(this.link.columnLabels).find(([, l]) => l.toLowerCase() === lower)?.[0];
    return p.columns.find((c) => c.id === byLabel) ?? p.columns.find((c) => statusLabel(c.name).toLowerCase() === lower);
  };
  /** Local label for a GitHub label name (created on first use, with GitHub's colour). */
  localLabelId(name) {
    const p = this.project();
    const hit = p.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (hit) return hit.id;
    const color = "#" + (this.repoLabels.get(name.toLowerCase())?.color ?? "8b949e");
    const label = { id: uid(), name, color };
    this.patchProject({ labels: [...p.labels, label] });
    this.link.labels[label.id] = { name, color };
    return label.id;
  }
  /* ------------------------------- milestones -------------------------------- */
  epicRecord(e) {
    return { title: e.name, description: normBody(e.description.text), due: e.dueDate };
  }
  async syncMilestones() {
    const repo = this.link.repo;
    const p = this.project();
    const remote = await this.gh.milestones(repo);
    for (const m of remote) if (m.node_id) this.milestoneNodes.set(m.number, m.node_id);
    const byNumber = new Map(remote.map((m) => [m.number, m]));
    const epicOf = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [m.number, eid]));
    const color = (n) => this.link.board?.epics[n]?.color ?? "#5e6ad2";
    for (const m of remote) {
      const R = { title: m.title, description: this.fromGitHub(normBody(m.description)), due: m.due_on ? m.due_on.slice(0, 10) : null };
      const eid = epicOf.get(m.number);
      if (!eid) {
        const sameName = this.data.epics.find((e2) => e2.projectId === p.id && !this.link.milestones[e2.id] && e2.name === m.title);
        if (sameName) {
          this.link.milestones[sameName.id] = { number: m.number, ...this.epicRecord(sameName) };
          continue;
        }
        const md = this.ctx.markdown;
        const epic = {
          id: uid(),
          projectId: p.id,
          name: R.title,
          description: { blocks: R.description ? md.toBlocks(R.description) : [], text: R.description },
          color: color(m.number),
          startDate: this.link.board?.epics[m.number]?.startDate ?? null,
          dueDate: R.due,
          order: this.data.epics.length * 1e3,
          createdAt: now(),
          updatedAt: now()
        };
        this.mutate((d) => ({ ...d, epics: [...d.epics, epic] }));
        this.link.milestones[epic.id] = { number: m.number, ...R };
        this.stats.pulled++;
        continue;
      }
      const e = this.data.epics.find((x) => x.id === eid);
      if (!e) continue;
      const base = this.link.milestones[eid];
      const L = this.epicRecord(e);
      const prefer = Date.parse(m.updated_at) > e.updatedAt ? "remote" : "local";
      const M = {
        title: pick(base.title, L.title, R.title, prefer).value,
        description: pick(base.description, L.description, R.description, prefer).value,
        due: pick(base.due, L.due, R.due, prefer).value
      };
      if (!same(M, L)) {
        const md = this.ctx.markdown;
        this.mutate((d) => ({
          ...d,
          epics: d.epics.map(
            (x) => x.id === eid ? {
              ...x,
              name: M.title,
              dueDate: M.due,
              description: M.description === L.description ? x.description : { blocks: md.toBlocks(M.description), text: M.description },
              updatedAt: now()
            } : x
          )
        }));
        this.stats.pulled++;
      }
      this.link.milestones[eid] = { number: m.number, ...R };
    }
    if (this.link.readOnly) return;
    for (const e of this.data.epics.filter((x) => x.projectId === p.id)) {
      const base = this.link.milestones[e.id];
      const L = this.epicRecord(e);
      const body = { title: L.title, description: this.toGitHub(L.description), due_on: L.due ? `${L.due}T12:00:00Z` : null };
      if (!base) {
        try {
          const { due_on, ...rest } = body;
          const m = await this.gh.createMilestone(repo, due_on ? body : rest);
          if (m.node_id) this.milestoneNodes.set(m.number, m.node_id);
          this.link.milestones[e.id] = { number: m.number, ...L, due: m.due_on ? m.due_on.slice(0, 10) : null };
        } catch (err) {
          if (!(err instanceof GitHubError && err.status === 422)) throw err;
          const m = (await this.gh.milestones(repo)).find((x) => x.title === L.title);
          if (m) this.link.milestones[e.id] = { number: m.number, title: m.title, description: normBody(m.description), due: m.due_on?.slice(0, 10) ?? null };
          else {
            this.notice(`Couldn't create the milestone for epic \u201C${L.title}\u201D: ${err.message}`);
            continue;
          }
        }
        this.stats.pushed++;
      } else if (!byNumber.has(base.number)) {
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
      await this.gh.deleteMilestone(repo, base.number);
      delete this.link.milestones[eid];
      this.stats.pushed++;
    }
  }
  deleteEpicLocally(id) {
    this.mutate((d) => ({
      ...d,
      epics: d.epics.filter((e) => e.id !== id),
      stories: d.stories.map((s) => s.epicId === id ? { ...s, epicId: null, updatedAt: now() } : s)
    }));
  }
  /* --------------------------------- stories -------------------------------- */
  issueToStory() {
    return new Map(Object.entries(this.link.storyIssue).map(([sid, n]) => [n, sid]));
  }
  localCanon(s) {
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
      parent: s.parentId ? this.link.storyIssue[s.parentId] ?? null : null,
      attachments: (s.attachments ?? []).filter(syncable).map(attachmentKey)
    };
  }
  /** Link to a file in the repo that works for people with access (images show inline in the issue). */
  fileUrl = (path) => `${this.link.repoUrl.replace(/\/$/, "")}/blob/${encodeURIComponent(this.link.branch ?? "main")}/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`;
  /** The issue body for a story: its description and the attachments section. */
  bodyFor(c) {
    return issueBody(this.toGitHub(c.body), c.attachments ?? [], this.fileUrl, this.paths.root);
  }
  /** New attachment list for a story from the merged keys (keeping files too big to sync). */
  mergeAttachments(s, keys) {
    const mine = new Map((s.attachments ?? []).map((a) => [attachmentKey(a), a]));
    const out = [];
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
  remoteCanon(i, parent) {
    const p = this.project();
    const epicOf = new Map(Object.entries(this.link.milestones).map(([eid, m]) => [m.number, eid]));
    const c = remoteCanon(i, {
      columns: p.columns,
      columnForLabel: this.columnForLabel,
      localLabelName: (n) => p.labels.find((l) => l.name.toLowerCase() === n.toLowerCase())?.name ?? n,
      epicForMilestone: (n) => epicOf.get(n) ?? null,
      parent
    });
    c.body = this.fromGitHub(c.body);
    return c;
  }
  /** Where a reference points on GitHub (null: not on GitHub, e.g. another project's story). */
  refUrl = (kind, ref) => {
    const p = this.project();
    const repoUrl = this.link.repoUrl.replace(/\/$/, "");
    if (kind === "story") {
      const keys = [p.key, this.link.sharedKey].filter(Boolean).map((k) => k.toLowerCase());
      const s = this.stories().find((x) => x.id === ref || keys.some((k) => `${k}-${x.number}` === ref.toLowerCase()));
      const n2 = s ? this.link.storyIssue[s.id] : void 0;
      return n2 ? `${repoUrl}/issues/${n2}` : null;
    }
    if (kind === "epic") {
      const e = this.data.epics.find((x) => x.projectId === p.id && (x.id === ref || x.name.toLowerCase() === ref.toLowerCase()));
      const m = e ? this.link.milestones[e.id] : void 0;
      return m ? `${repoUrl}/milestone/${m.number}` : null;
    }
    const n = this.data.notes.find((x) => x.projectId === p.id && (x.id === ref || (x.title.trim() || "Untitled note").toLowerCase() === ref.toLowerCase()));
    const b = n ? this.link.notes[n.id] : void 0;
    return b ? `${repoUrl}/blob/${encodeURIComponent(this.link.branch ?? "main")}/${b.path.split("/").map(encodeURIComponent).join("/")}` : null;
  };
  /** Can more references in this story's body be linked than when it was last sent? */
  relink(L, base) {
    return !!base.unresolved && unresolvedRefs(this.toGitHub(L.body)) < base.unresolved;
  }
  toGitHub(md) {
    return md.includes("#pb:") ? toGitHubLinks(md, this.refUrl) : md;
  }
  fromGitHub(md) {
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
        return n ? n.title.trim() || "Untitled note" : null;
      }
    });
  }
  /** Give story `id` the number `n`; a story without an issue that holds `n` moves to a free number. */
  renumber(id, n) {
    const p = this.project();
    const stories = this.stories();
    const holder = stories.find((s) => s.number === n && s.id !== id);
    let next = Math.max(p.nextNumber, n + 1, ...stories.map((s) => s.number + 1));
    const story = stories.find((s) => s.id === id);
    if (holder) {
      const holderIssue = this.link.storyIssue[holder.id];
      if (holderIssue === n) throw new Error(`Two stories claim issue #${n}`);
      this.patchStory(holder.id, { number: next });
      next++;
    }
    if (story && story.number !== n) {
      this.patchStory(id, { number: n });
      if (story.number > 0) this.notice(`${p.key}-${story.number} is now ${p.key}-${n} (its GitHub issue number).`);
    }
    if (next !== p.nextNumber) this.patchProject({ nextNumber: next });
  }
  /** Apply merged values to a local story (only fields that differ). */
  applyCanon(s, M, L) {
    const patch = {};
    if (M.title !== L.title) patch.title = M.title;
    if (M.body !== L.body) patch.description = { blocks: M.body ? this.ctx.markdown.toBlocks(M.body) : [], text: M.body };
    if (M.column !== L.column && M.column) {
      patch.columnId = M.column;
      const inTarget = this.stories().filter((x) => x.columnId === M.column);
      patch.order = (inTarget.length ? Math.max(...inTarget.map((x) => x.order)) : 0) + 1e3;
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
  applyParent(storyId, parentIssue) {
    const byIssue = this.issueToStory();
    const parentId = parentIssue ? byIssue.get(parentIssue) ?? null : null;
    const stories = this.stories();
    const s = stories.find((x) => x.id === storyId);
    if (!s || s.parentId === parentId) return;
    if (parentId) {
      const parent = stories.find((x) => x.id === parentId);
      const hasChildren = stories.some((x) => x.parentId === storyId);
      if (!parent || parent.parentId || hasChildren || parentId === storyId) return;
    }
    this.patchStory(storyId, { parentId, updatedAt: now() });
  }
  importable(i) {
    if (Date.parse(i.created_at) >= Date.parse(this.link.linkedAt)) return true;
    if (this.link.importMode === "all") return true;
    if (this.link.importMode === "open") return i.state === "open";
    return false;
  }
  async pullIssues() {
    const repo = this.link.repo;
    const issues = await this.gh.issuesSince(repo, this.link.since);
    const parents = [];
    let maxUpdated = this.link.since;
    for (const i of issues) {
      if (!maxUpdated || i.updated_at > maxUpdated) maxUpdated = i.updated_at;
      const n = i.number;
      const key = String(n);
      if (this.link.tombstones.includes(n)) continue;
      const base = this.link.issues[key];
      const known = parentFromIssue(i, repo);
      if (base && base.updatedAt === i.updated_at && same(this.remoteCanon(i, known === void 0 ? base.canon.parent : known), base.canon)) continue;
      const byIssue = this.issueToStory();
      const sid = byIssue.get(n);
      const story = sid ? this.stories().find((s) => s.id === sid) : void 0;
      if (labelNames(i).some(isDeletedLabel)) {
        if (story) this.mutate((d) => ({ ...d, stories: d.stories.filter((s) => s.id !== story.id).map((s) => s.parentId === story.id ? { ...s, parentId: null } : s) }));
        if (sid) delete this.link.storyIssue[sid];
        delete this.link.issues[key];
        this.link.tombstones.push(n);
        if (story) this.stats.pulled++;
        continue;
      }
      if (!base) {
        const mine = !this.me || !i.user || i.user.login.toLowerCase() === this.me.toLowerCase();
        const orphanOf = mine ? Object.entries(this.link.pending ?? {}).find(([id, p2]) => p2.title === i.title && i.created_at >= p2.at && p2.got !== n && this.stories().some((x) => x.id === id)) : void 0;
        if (orphanOf && this.link.storyIssue[orphanOf[0]]) {
          if (!this.link.readOnly) {
            await this.gh.updateIssue(repo, n, { state: "closed", state_reason: "not_planned", labels: [...labelNames(i), DELETED_LABEL] });
            this.notice(`Closed #${n}: an accidental copy of #${this.link.storyIssue[orphanOf[0]]} (the connection dropped while creating it).`);
          }
          this.link.tombstones.push(n);
          continue;
        }
        if (orphanOf) {
          const [id] = orphanOf;
          delete this.link.pending[id];
          this.link.storyIssue[id] = n;
          const parent3 = known !== void 0 ? known : await this.gh.parentOf(repo, n);
          this.link.issues[key] = this.baseOf(i, this.remoteCanon(i, parent3));
          this.renumber(id, n);
          continue;
        }
        if (!this.importable(i)) continue;
        const parent2 = known !== void 0 ? known : await this.gh.parentOf(repo, n);
        const R2 = this.remoteCanon(i, parent2);
        this.createLocalStory(i, R2);
        parents.push([this.issueToStory().get(n), parent2]);
        this.link.issues[key] = this.baseOf(i, R2);
        this.stats.pulled++;
        continue;
      }
      const parent = known !== void 0 ? known : await this.gh.parentOf(repo, n);
      const R = this.remoteCanon(i, parent);
      if (!story) {
        this.link.issues[key] = { ...base, nodeId: i.node_id ?? base.nodeId, state: stateKeyOf(i), updatedAt: i.updated_at };
        continue;
      }
      for (const key2 of R.attachments) {
        const { id, name } = parseAttachmentKey(key2);
        (this.link.files ??= {})[id] = attachmentPath(id, name, this.paths.root);
      }
      const L = this.localCanon(story);
      const prefer = Date.parse(i.updated_at) > story.updatedAt ? "remote" : "local";
      const M = {};
      for (const f of CANON_FIELDS) M[f] = pick(base.canon[f], L[f], R[f], prefer).value;
      this.applyCanon(story, M, L);
      if (!same(M.parent, L.parent)) parents.push([story.id, M.parent]);
      this.link.issues[key] = this.baseOf(i, R);
    }
    for (const [sid, parent] of parents) this.applyParent(sid, parent);
    for (const [id, p2] of Object.entries(this.link.pending ?? {})) if (p2.got) delete this.link.pending[id];
    this.link.since = maxUpdated;
    const p = this.project();
    const maxIssue = Math.max(0, ...Object.keys(this.link.issues).map(Number), ...this.link.tombstones);
    if (p.nextNumber <= maxIssue) this.patchProject({ nextNumber: maxIssue + 1 });
  }
  createLocalStory(i, R) {
    const p = this.project();
    const id = uid();
    const column = R.column || p.columns[0].id;
    const inCol = this.stories().filter((s) => s.columnId === column);
    const order = this.link.board?.order[i.number] ?? (inCol.length ? Math.max(...inCol.map((s) => s.order)) : 0) + 1e3;
    const story = {
      id,
      projectId: p.id,
      number: -1,
      // set by renumber() below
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
      updatedAt: now()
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
  async push() {
    if (this.link.readOnly) return;
    await this.ensureNodeIds();
    for (let round = 0; round < 3; round++) {
      const { ops, creates } = await this.storyOps();
      if (creates) {
        await this.send(ops);
        await this.persist();
        continue;
      }
      await this.commitAndSend(ops);
      return;
    }
  }
  /** Send `ops` together with the files commit; if someone committed meanwhile, merge their files and retry. */
  async commitAndSend(ops) {
    for (let attempt = 0; ; attempt++) {
      const files = await this.fileChanges();
      let conflict = false;
      const commit = files ? await this.commitOp(files, () => conflict = true) : null;
      if (commit && !this.head) {
        await this.gh.writeFile(this.link.repo, this.paths.board, boardText(this.localBoard()), "Boardpond: start syncing");
        this.head = await this.gh.head(this.link.repo, this.link.branch);
        continue;
      }
      await this.send(commit ? [...ops, commit] : ops);
      await this.persist();
      ops = [];
      if (!conflict) return;
      if (attempt >= 2) {
        this.notice("The repository kept changing while syncing; the files will be sent on the next sync.");
        return;
      }
      this.head = await this.gh.head(this.link.repo, this.link.branch);
      await this.pullBoard();
      await this.pullNotes();
    }
  }
  /** Send mutations, at most 40 per request (GitHub limits how much one request may do). */
  async send(ops) {
    for (let i = 0; i < ops.length; i += 40) {
      const chunk = ops.slice(i, i + 40);
      const defs = chunk.map((o, k) => `$i${k}: ${o.inputType}!`).join(", ");
      const fields = chunk.map((o, k) => `  o${k}: ${o.field}(input: $i${k}) { ${o.select} }`).join("\n");
      const vars = Object.fromEntries(chunk.map((o, k) => [`i${k}`, o.input]));
      const { data, errors } = await this.gh.graphql(`mutation(${defs}) {
${fields}
}`, vars);
      chunk.forEach((o, k) => {
        const err = errors.find((e) => e.path?.[0] === `o${k}`);
        const res = data?.[`o${k}`];
        if (res && !err) o.done(res);
        else o.fail(err ?? { message: "GitHub returned no result" });
      });
    }
  }
  /** GraphQL ids for issues we knew before they were stored (one query for all of them). */
  async ensureNodeIds() {
    const missing = Object.entries(this.link.issues).filter(([, b]) => !b.nodeId).map(([n]) => Number(n));
    if (!missing.length) return;
    const [owner, name] = this.link.repo.split("/");
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      const q = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
${chunk.map((n) => `  n${n}: issue(number: ${n}) { id }`).join("\n")}
} }`;
      const { data } = await this.gh.graphql(q, { owner, name });
      for (const n of chunk) {
        const id = data?.repository?.[`n${n}`]?.id;
        if (id) this.link.issues[n] = { ...this.link.issues[n], nodeId: id };
      }
    }
  }
  /** The mutations that make GitHub's issues match the stories. */
  async storyOps() {
    const repo = this.link.repo;
    const p = () => this.project();
    const colOf = (id) => p().columns.find((c) => c.id === id);
    const labelNamesFor = async (c) => {
      const col = colOf(c.column);
      const names = issueLabels(c, col, col ? this.link.columnLabels[col.id] : void 0);
      for (const n of names) {
        const lower = n.toLowerCase();
        const managed = MANAGED_COLORS[lower] ?? (col && lower === (this.link.columnLabels[col.id] ?? "").toLowerCase() ? MANAGED_COLORS[`kind:${col.kind}`] : void 0);
        const local = p().labels.find((l) => l.name.toLowerCase() === lower)?.color;
        await this.ensureLabel(n, managed ?? local ?? "8b949e");
      }
      return names;
    };
    const labelIds = async (names) => (await Promise.all(names.map((n) => this.labelNode(n)))).filter((x) => !!x);
    const milestoneOf = (epic) => epic ? this.link.milestones[epic]?.number ?? null : null;
    const milestoneNode = (epic) => {
      const n = milestoneOf(epic);
      return n ? this.milestoneNodes.get(n) ?? null : null;
    };
    const ops = [];
    let creates = 0;
    for (const s of this.stories()) {
      let n = this.link.storyIssue[s.id];
      if (n && !this.link.issues[n]) {
        delete this.link.storyIssue[s.id];
        n = void 0;
      }
      const L = this.localCanon(s);
      const col = colOf(L.column);
      const want = stateKey(issueState(L, col));
      if (!n) {
        if (!this.link.repoNodeId) throw new Error(`Can't find ${repo} on GitHub.`);
        const title = L.title || "Untitled";
        const names = await labelNamesFor(L);
        (this.link.pending ??= {})[s.id] = { title, at: new Date(this.gh.now() - 10 * 6e4).toISOString() };
        const ms = milestoneNode(L.epic);
        creates++;
        ops.push({
          field: "createIssue",
          inputType: "CreateIssueInput",
          input: { repositoryId: this.link.repoNodeId, title, body: this.bodyFor(L), labelIds: await labelIds(names), ...ms ? { milestoneId: ms } : {} },
          select: "issue { id databaseId number url createdAt updatedAt }",
          done: (r) => {
            const i = r.issue;
            const sent = {
              id: i.databaseId,
              node_id: i.id,
              number: i.number,
              title,
              body: this.bodyFor(L),
              state: "open",
              labels: names.map((name) => ({ name })),
              milestone: milestoneOf(L.epic) ? { number: milestoneOf(L.epic) } : null,
              html_url: i.url,
              created_at: i.createdAt,
              updated_at: i.updatedAt
            };
            this.link.pending[s.id] = { ...this.link.pending[s.id], got: i.number };
            this.link.storyIssue[s.id] = i.number;
            this.link.issues[i.number] = { ...this.baseOf(sent, this.remoteCanon(sent, null)), unresolved: unresolvedRefs(this.toGitHub(L.body)) };
            this.renumber(s.id, i.number);
            this.stats.created++;
          },
          fail: (e) => this.notice(`Couldn't create an issue for \u201C${title}\u201D: ${e.message}`)
        });
        continue;
      }
      if (s.number !== n) this.renumber(s.id, n);
      const base = this.link.issues[n];
      const have = base.state ?? stateKey(issueState(base.canon, colOf(base.canon.column)));
      const changed = CANON_FIELDS.filter((f) => !same(L[f], base.canon[f]));
      const relink = this.relink(L, base);
      if (!changed.length && have === want && !relink) continue;
      if (!base.nodeId) continue;
      const group = { left: 0, ok: true, updatedAt: base.updatedAt };
      const finish = () => {
        if (--group.left || !group.ok) return;
        this.link.issues[n] = { ...this.link.issues[n], canon: L, state: want, updatedAt: group.updatedAt, unresolved: unresolvedRefs(this.toGitHub(L.body)) };
        this.stats.pushed++;
      };
      const add = (op, soft = false) => {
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
          }
        });
      };
      const input = {};
      if (changed.includes("title")) input.title = L.title || "Untitled";
      if (changed.includes("body") || changed.includes("attachments") || relink) input.body = this.bodyFor(L);
      if (changed.some((f) => f === "labels" || f === "column" || f === "archived" || f === "type" || f === "priority")) input.labelIds = await labelIds(await labelNamesFor(L));
      if (changed.includes("epic")) input.milestoneId = milestoneNode(L.epic);
      if (Object.keys(input).length) add({ field: "updateIssue", inputType: "UpdateIssueInput", input: { id: base.nodeId, ...input }, select: "issue { updatedAt }" });
      if (have !== want) {
        if (have !== "open") add({ field: "reopenIssue", inputType: "ReopenIssueInput", input: { issueId: base.nodeId }, select: "issue { updatedAt }" });
        if (want !== "open")
          add({ field: "closeIssue", inputType: "CloseIssueInput", input: { issueId: base.nodeId, stateReason: want === "closed:not_planned" ? "NOT_PLANNED" : "COMPLETED" }, select: "issue { updatedAt }" });
      }
      if (changed.includes("parent")) {
        if (L.parent) {
          const parentNode = this.link.issues[L.parent]?.nodeId;
          if (!parentNode) continue;
          add({ field: "addSubIssue", inputType: "AddSubIssueInput", input: { issueId: parentNode, subIssueId: base.nodeId, replaceParent: true }, select: "subIssue { updatedAt }" }, true);
        } else if (base.canon.parent) {
          const oldParent = this.link.issues[base.canon.parent]?.nodeId;
          if (oldParent) add({ field: "removeSubIssue", inputType: "RemoveSubIssueInput", input: { issueId: oldParent, subIssueId: base.nodeId }, select: "subIssue { updatedAt }" }, true);
        }
      }
      if (!group.left) {
        group.left = 1;
        finish();
      }
    }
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
      const add = (op) => {
        group.left++;
        ops.push({ ...op, done: finish, fail: (e) => (group.ok = /not.?found|could not resolve/i.test(e.message) && group.ok, finish()) });
      };
      add({ field: "updateIssue", inputType: "UpdateIssueInput", input: { id: base.nodeId, labelIds: await labelIds(names) }, select: "issue { updatedAt }" });
      const have = base.state ?? "open";
      if (have === "closed:completed") add({ field: "reopenIssue", inputType: "ReopenIssueInput", input: { issueId: base.nodeId }, select: "issue { updatedAt }" });
      if (have !== "closed:not_planned") add({ field: "closeIssue", inputType: "CloseIssueInput", input: { issueId: base.nodeId, stateReason: "NOT_PLANNED" }, select: "issue { updatedAt }" });
    }
    return { ops, creates };
  }
  /** Files that differ from what's in the repo: board.json and notes. Null when there's nothing to commit. */
  async fileChanges() {
    const additions = [];
    const deletions = [];
    const local = this.localBoard();
    if (!this.link.board || !this.link.boardSha || !same(local, this.link.board)) {
      additions.push({
        path: this.paths.board,
        text: boardText(local),
        apply: (sha) => {
          this.link.board = local;
          this.link.boardSha = sha;
        }
      });
    }
    const p = this.project();
    const notes = this.data.notes.filter((n) => n.projectId === p.id);
    for (const n of notes) {
      const text = this.noteMarkdown(n);
      const base = this.link.notes[n.id];
      if (base && text === base.localText && n.title === base.title && n.pinned === base.pinned) continue;
      const path = base?.path ?? `${this.paths.notes}/${slugify(n.title)}-${n.id.replace(/[^a-z0-9]/gi, "").slice(0, 8)}.md`;
      const title = n.title, pinned = n.pinned;
      additions.push({
        path,
        text: noteText(n, this.toGitHub(text)),
        apply: (sha) => {
          this.link.notes[n.id] = { path, sha, title, pinned, text, localText: text };
          this.stats.notes++;
        }
      });
    }
    const files = this.link.files ??= {};
    const used = /* @__PURE__ */ new Map();
    for (const st of this.stories()) for (const a of st.attachments ?? []) if (syncable(a)) used.set(a.id, a);
    let budget = 40 * 1024 * 1024;
    for (const [id, a] of used) {
      if (files[id] || this.link.missing?.includes(id)) continue;
      const blob = await this.ctx.attachments.get(id, a.type);
      if (!blob) continue;
      if (blob.size > budget && additions.length) {
        this.notice("Some attachments will be uploaded on the next sync (too much for one go).");
        break;
      }
      budget -= blob.size;
      const path = attachmentPath(id, a.name, this.paths.root);
      additions.push({ path, bytes: new Uint8Array(await blob.arrayBuffer()), apply: () => void (files[id] = path) });
    }
    for (const [id, path] of Object.entries(files)) {
      if (used.has(id)) continue;
      const dir = path.slice(0, path.lastIndexOf("/"));
      const still = (await this.gh.listDir(this.link.repo, dir, this.head ?? void 0)).some((f) => f.path === path);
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
        }
      });
    }
    return additions.length || deletions.length ? { additions, deletions } : null;
  }
  /** One commit with every file change, made only if the branch is still where we read it. */
  async commitOp(files, onConflict) {
    const shas = await Promise.all(files.additions.map((a) => gitBlobSha(a.bytes ?? a.text ?? "")));
    const isAtt = (path) => path.startsWith(this.paths.attachments + "/");
    const notesAdded = files.additions.filter((a) => a.path !== this.paths.board && !isAtt(a.path)).length;
    const attAdded = files.additions.filter((a) => isAtt(a.path)).length;
    const what = [
      files.additions.some((a) => a.path === this.paths.board) && "board",
      notesAdded && `${notesAdded} note(s)`,
      attAdded && `${attAdded} attachment(s)`,
      files.deletions.length && `${files.deletions.length} deleted file(s)`
    ].filter(Boolean);
    return {
      field: "createCommitOnBranch",
      inputType: "CreateCommitOnBranchInput",
      input: {
        branch: { repositoryNameWithOwner: this.link.repo, branchName: this.link.branch },
        expectedHeadOid: this.head,
        message: { headline: `Boardpond: sync ${what.join(", ")}` },
        fileChanges: {
          additions: files.additions.map((a) => ({ path: a.path, contents: a.bytes ? bytesToBase64(a.bytes) : utf8ToBase64(a.text ?? "") })),
          deletions: files.deletions.map((d) => ({ path: d.path }))
        }
      },
      select: "commit { oid }",
      done: (r) => {
        this.head = r.commit.oid;
        files.additions.forEach((a, k) => a.apply(shas[k]));
        files.deletions.forEach((d) => d.apply());
      },
      fail: (e) => {
        if (/expected|head|oid|stale|not.*(point|match)|conflict/i.test(e.message)) onConflict();
        else this.notice(`Couldn't save files (board, notes, attachments) to GitHub: ${e.message}`);
      }
    };
  }
  /* ---------------------------------- notes ---------------------------------- */
  noteMarkdown(n) {
    return this.ctx.markdown.fromBlocks(n.content ?? []).trim();
  }
  /** Download teammates' attachment files (and ones that failed last time). */
  async fetchAttachments() {
    const want = /* @__PURE__ */ new Set([...this.toFetch, ...this.link.missing ?? []]);
    this.toFetch.clear();
    if (!want.size) return;
    const missing = [];
    for (const id of want) {
      const holder = this.stories().find((s) => (s.attachments ?? []).some((a2) => a2.id === id));
      const a = holder?.attachments.find((x) => x.id === id);
      if (!holder || !a) continue;
      try {
        const bytes = await this.gh.readBinary(this.link.repo, attachmentPath(a.id, a.name, this.paths.root), this.head ?? void 0);
        if (!bytes) throw new Error("not in the repository yet");
        await this.ctx.attachments.put(id, new Blob([bytes], { type: a.type }));
        for (const st of this.stories())
          if ((st.attachments ?? []).some((x) => x.id === id && x.size !== bytes.length))
            this.patchStory(st.id, { attachments: st.attachments.map((x) => x.id === id ? { ...x, size: bytes.length } : x) });
      } catch (err) {
        missing.push(id);
        this.notice(`Couldn't download attachment \u201C${a.name}\u201D (${err.message}); trying again next sync.`);
      }
    }
    this.link.missing = missing.length ? missing : void 0;
  }
  async pullNotes() {
    const repo = this.link.repo;
    const md = this.ctx.markdown;
    const p = this.project();
    const files = (await this.gh.listDir(repo, this.paths.notes, this.head ?? void 0)).filter((f) => f.name.endsWith(".md"));
    const byPath = new Map(files.map((f) => [f.path, f]));
    const noteOfPath = new Map(Object.entries(this.link.notes).map(([id, b]) => [b.path, id]));
    const notes = () => this.data.notes.filter((n) => n.projectId === p.id);
    const setNote = (id, patch) => this.mutate((d) => ({ ...d, notes: d.notes.map((n) => n.id === id ? { ...n, ...patch, updatedAt: now() } : n) }));
    for (const f of files) {
      const knownId = noteOfPath.get(f.path);
      const base = knownId ? this.link.notes[knownId] : void 0;
      if (base && base.sha === f.sha) continue;
      const file = await this.gh.readFile(repo, f.path, this.head ?? void 0);
      if (!file) continue;
      const parsed = parseNote(file.text, f.name.replace(/\.md$/, ""));
      parsed.body = this.fromGitHub(parsed.body);
      const id = knownId ?? parsed.id ?? `gh-${slugify(f.path)}`;
      const local = notes().find((n) => n.id === id);
      const remoteBlocks = parsed.body ? md.toBlocks(parsed.body) : [];
      const record = (localText2) => ({ path: f.path, sha: file.sha, title: parsed.title, pinned: parsed.pinned, text: parsed.body, localText: localText2 });
      if (!local) {
        const note = { id, projectId: p.id, title: parsed.title, content: remoteBlocks, excerpt: excerpt(parsed.body), pinned: parsed.pinned, createdAt: now(), updatedAt: now() };
        this.mutate((d) => ({ ...d, notes: [...d.notes, note] }));
        this.link.notes[id] = record(md.fromBlocks(remoteBlocks).trim());
        this.stats.notes++;
        continue;
      }
      const localText = this.noteMarkdown(local);
      const localChanged = !base || localText !== base.localText;
      const prefer = "remote";
      const title = pick(base?.title, local.title, parsed.title, prefer).value;
      const pinned = pick(base?.pinned, local.pinned, parsed.pinned, prefer).value;
      if (!localChanged || localText === parsed.body) {
        setNote(id, { title, pinned, content: remoteBlocks, excerpt: excerpt(parsed.body) });
      } else {
        const merged = base ? mergeText(base.text, localText, parsed.body) : { text: parsed.body, conflict: localText !== parsed.body };
        if (!merged.conflict) {
          setNote(id, { title, pinned, content: md.toBlocks(merged.text), excerpt: excerpt(merged.text) });
        } else {
          setNote(id, { title, pinned, content: remoteBlocks, excerpt: excerpt(parsed.body) });
          const copy = {
            id: uid(),
            projectId: p.id,
            title: `${local.title} (your conflicting copy)`,
            content: local.content,
            excerpt: local.excerpt,
            pinned: false,
            createdAt: now(),
            updatedAt: now()
          };
          this.mutate((d) => ({ ...d, notes: [...d.notes, copy] }));
          this.notice(`Note \u201C${local.title}\u201D was changed on both sides: your version was saved as \u201C${copy.title}\u201D.`);
        }
      }
      this.link.notes[id] = record(md.fromBlocks(remoteBlocks).trim());
      this.stats.notes++;
    }
    for (const [id, base] of Object.entries(this.link.notes)) {
      if (byPath.has(base.path)) continue;
      const local = notes().find((n) => n.id === id);
      if (local && this.noteMarkdown(local) === base.localText && local.title === base.title) {
        this.mutate((d) => ({ ...d, notes: d.notes.filter((n) => n.id !== id) }));
        this.stats.notes++;
      }
      delete this.link.notes[id];
    }
  }
};

// src/main.ts
var CHECK_MS = 6e4;
function activate(ctx) {
  const st = ctx.storage;
  const api = () => st.get("apiBase") || DEFAULT_API;
  const timeout = () => st.get("timeoutMs") || 3e4;
  let token = st.get("token") ?? "";
  let user = st.get("user") ?? null;
  let links = st.get("links") ?? [];
  const runtime = /* @__PURE__ */ new Map();
  let gh = token ? new GitHub(token, api(), timeout()) : null;
  let panel = { kind: "none" };
  let repoCache = null;
  let orgCache = null;
  const listeners = /* @__PURE__ */ new Set();
  const changed = () => {
    listeners.forEach((fn) => fn());
    refreshButton();
  };
  const saveLinks = () => st.set("links", links);
  let running = null;
  let queued = null;
  const incoming = /* @__PURE__ */ new Map();
  async function syncAll(only) {
    if (!gh || !links.length) return;
    const want = only ? /* @__PURE__ */ new Set([only]) : "all";
    if (running) {
      queued = queued === "all" || want === "all" ? "all" : /* @__PURE__ */ new Set([...queued ?? [], ...want]);
      return running;
    }
    running = (async () => {
      let batch = want;
      while (batch) {
        queued = null;
        for (const link of [...links]) {
          if (batch !== "all" && !batch.has(link.projectId)) continue;
          runtime.set(link.projectId, { state: "syncing" });
          changed();
          try {
            await new LinkSync(ctx, gh, link, saveLinks, user?.login ?? null).run();
            runtime.set(link.projectId, { state: "idle" });
            incoming.set(link.projectId, 0);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            link.error = msg;
            runtime.set(link.projectId, { state: "error", message: msg });
            ctx.log("sync failed", link.repo, e);
            await saveLinks();
            if (e instanceof GitHubError && e.status === 401) break;
          }
          changed();
        }
        batch = queued;
      }
    })();
    try {
      await running;
    } finally {
      running = null;
      changed();
    }
  }
  let checking = false;
  async function checkRemote() {
    if (!gh || !links.length || running || checking) return;
    checking = true;
    try {
      for (const link of links) {
        if (running) break;
        try {
          incoming.set(link.projectId, await new LinkSync(ctx, gh, link, saveLinks, user?.login ?? null).checkRemote());
        } catch (e) {
          ctx.log("check failed", link.repo, e);
        }
      }
    } finally {
      checking = false;
      changed();
    }
  }
  const activeLink = () => {
    const id = ctx.app.store.getState().data.settings.activeProjectId;
    return links.find((l) => l.projectId === id) ?? null;
  };
  const syncButton = ctx.ui.registerSyncButton({
    label: "GitHub",
    onSync: () => {
      const link = activeLink();
      return link ? syncAll(link.projectId) : void 0;
    }
  });
  ctx.onDispose(() => syncButton.dispose());
  let badgeKey = "";
  function refreshBadges() {
    const badges = links.map((l) => ({
      projectId: l.projectId,
      icon: "github",
      title: `Synced with GitHub \xB7 ${l.repo}${l.readOnly ? " (read-only)" : ""}${l.error ? " \xB7 last sync failed" : ""}`
    }));
    const key = JSON.stringify(badges);
    if (key === badgeKey) return;
    badgeKey = key;
    ctx.ui.setProjectBadges?.(badges);
  }
  function refreshButton() {
    refreshBadges();
    const link = activeLink();
    if (!gh || !link) return syncButton.update({ hidden: true, outgoing: 0, incoming: 0, lastSync: null });
    const outgoing = pendingTotal(new LinkSync(ctx, gh, link, saveLinks).pending());
    const inc = incoming.get(link.projectId) ?? 0;
    syncButton.update({
      busy: runtime.get(link.projectId)?.state === "syncing",
      outgoing,
      incoming: inc,
      lastSync: link.lastSync,
      error: link.error,
      details: [`Repository: ${link.repo}${link.readOnly ? " (read-only: your changes stay here)" : ""}`]
    });
  }
  let recount = null;
  const unsub = ctx.app.store.subscribe((s, prev) => {
    if (!links.length || s.data === prev.data || running) return;
    if (recount) clearTimeout(recount);
    recount = setTimeout(() => {
      recount = null;
      changed();
    }, 300);
  });
  ctx.onDispose(unsub);
  ctx.onDispose(() => recount && clearTimeout(recount));
  const poll = setInterval(() => void checkRemote(), links.length > 3 ? CHECK_MS * 2 : CHECK_MS);
  ctx.onDispose(() => clearInterval(poll));
  const onFocus = () => void checkRemote();
  window.addEventListener("focus", onFocus);
  ctx.onDispose(() => window.removeEventListener("focus", onFocus));
  const first = setTimeout(() => {
    refreshButton();
    void checkRemote();
  }, 1e3);
  ctx.onDispose(() => clearTimeout(first));
  async function connectToken(raw) {
    const t = raw.trim();
    if (!t) throw new Error("Paste the token first.");
    const client = new GitHub(t, api(), timeout());
    const u = await client.user();
    token = t;
    user = u;
    gh = client;
    await st.set("token", t);
    await st.set("user", u);
    repoCache = null;
    changed();
    void syncAll();
  }
  async function signOut() {
    const ok = await ctx.ui.confirm({
      title: "Disconnect GitHub?",
      message: "Syncing stops for every project. Your boards and the GitHub repos are kept; connect again any time.",
      confirmLabel: "Disconnect"
    });
    if (!ok) return;
    token = "";
    user = null;
    gh = null;
    await st.delete("token");
    await st.delete("user");
    changed();
  }
  const data = () => ctx.app.store.getState().data;
  const linkOf = (projectId) => links.find((l) => l.projectId === projectId);
  async function repos() {
    repoCache ??= (await gh.repos()).filter((r) => r.has_issues !== false);
    return repoCache;
  }
  async function orgs() {
    orgCache ??= (await gh.orgs()).map((o) => o.login);
    return orgCache;
  }
  async function readBoardFile(repo) {
    return await gh.readFile(repo, BOARD_PATH) ?? await gh.readFile(repo, LEGACY_BOARD_PATH);
  }
  async function connectProject(projectId, repo, importMode) {
    const project = data().projects.find((p) => p.id === projectId);
    const taken = links.find((l) => l.repo.toLowerCase() === repo.full_name.toLowerCase());
    if (taken) throw new Error(`${repo.full_name} is already connected to another project here.`);
    const board = await readBoardFile(repo.full_name);
    const existing = board ? parseBoard(board.text) : null;
    if (existing) {
      const open = await ctx.ui.confirm({
        title: `${repo.full_name} already has a board`,
        message: `It holds the project \u201C${existing.project.name}\u201D (${existing.project.key}). Open it as its own project instead of mixing it into \u201C${project.name}\u201D?`,
        confirmLabel: "Open it instead"
      });
      if (open) return openProject(repo);
      return;
    }
    const link = newLink(projectId, repo.full_name, repo.html_url, importMode);
    link.readOnly = repo.permissions ? !repo.permissions.push : false;
    links = [...links, link];
    await saveLinks();
    panel = { kind: "none" };
    changed();
    ctx.ui.toast(`Connecting ${project.name} to ${repo.full_name}\u2026`);
    await syncAll(projectId);
    if (!link.error) ctx.ui.toast(`${project.name} is synced with GitHub`);
  }
  async function createRepoAndConnect(projectId, owner, name) {
    const project = data().projects.find((p) => p.id === projectId);
    const repo = await gh.createRepo(owner, name, `Boardpond: ${project.name}`);
    repoCache = null;
    await connectProject(projectId, repo, "none");
  }
  async function openProject(repo) {
    const already = links.find((l) => l.repo.toLowerCase() === repo.full_name.toLowerCase());
    if (already) {
      ctx.app.store.getState().setActiveProject(already.projectId);
      throw new Error(`${repo.full_name} is already open here.`);
    }
    const file = await readBoardFile(repo.full_name);
    const board = file ? parseBoard(file.text) : null;
    if (!board) {
      const ok = await ctx.ui.confirm({
        title: `Make a project from ${repo.full_name}?`,
        message: "This repo has no Boardpond data yet. A new project is created from its open issues, and the board is saved to the repo.",
        confirmLabel: "Create project"
      });
      if (!ok) return;
    }
    const s = ctx.app.store.getState();
    const project = s.createProject({
      name: board?.project.name ?? repo.name,
      key: board?.project.key,
      color: board?.project.color,
      withDefaultLabels: false
    });
    if (board) {
      ctx.app.store.setState((x) => ({
        data: { ...x.data, projects: x.data.projects.map((p) => p.id === project.id ? { ...p, columns: board.columns.map((c) => ({ ...c })) } : p) }
      }));
    }
    const link = newLink(project.id, repo.full_name, repo.html_url, board ? "all" : "open");
    link.readOnly = repo.permissions ? !repo.permissions.push : false;
    if (board && board.project.key !== project.key) {
      link.sharedKey = board.project.key;
      link.notices.push(`You already have a project with the key ${board.project.key}, so this one is ${project.key} here (still ${board.project.key} for everyone else).`);
    }
    links = [...links, link];
    await saveLinks();
    panel = { kind: "none" };
    ctx.app.store.getState().setActiveProject(project.id);
    changed();
    ctx.ui.toast(`Opening ${repo.full_name}\u2026`);
    await syncAll(project.id);
    if (!link.error) ctx.ui.toast(`${project.name} is ready${link.readOnly ? " (read-only: you can view but not push changes)" : ""}`);
  }
  async function disconnect(projectId) {
    const link = linkOf(projectId);
    if (!link) return;
    const ok = await ctx.ui.confirm({
      title: `Stop syncing with ${link.repo}?`,
      message: "The project stays here and the issues stay on GitHub; they just stop updating each other. You can connect again later (issues are matched back by number).",
      confirmLabel: "Stop syncing"
    });
    if (!ok) return;
    links = links.filter((l) => l !== link);
    runtime.delete(projectId);
    await saveLinks();
    changed();
  }
  ctx.ui.registerStoryMenuItem({
    id: "open-on-github",
    label: "Open issue on GitHub",
    run(ids) {
      const story = data().stories.find((s) => s.id === ids[0]);
      const link = story && linkOf(story.projectId);
      const n = story && link?.storyIssue[story.id];
      if (!link || !n) {
        ctx.ui.toast(link ? "This story is not on GitHub yet: press Sync (sidebar, above Settings) first." : "This story's project isn't connected to GitHub.", "error");
        return;
      }
      void ctx.host.openExternal(link.issues[n]?.url ?? `${link.repoUrl}/issues/${n}`);
    }
  });
  ctx.ui.registerView({
    id: "main",
    title: "GitHub Sync",
    icon: "\u{1F419}",
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 3e4);
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    }
  });
  function view() {
    const root = h("div", { class: "ghs" }, style());
    root.append(
      h("h1", {}, "\u{1F419} GitHub Sync"),
      h(
        "p",
        { class: "ghs-muted" },
        "Share projects through a GitHub repo. Stories become issues (same numbers), epics milestones, sub tasks sub-issues; notes and the board layout are saved as files. Everyone with access to the repo can open the project and work on it with you. Nothing is sent or received until you press Sync (in the sidebar, above Settings)."
      )
    );
    if (!gh || !user) {
      root.append(connectCard());
      return root;
    }
    root.append(accountCard(), projectsCard());
    if (panel.kind === "connect") root.append(connectProjectPanel(panel.projectId));
    if (panel.kind === "open") root.append(openPanel());
    return root;
  }
  function connectCard() {
    const input = h("input", { class: "ghs-input grow", placeholder: "Paste your token (ghp_\u2026 or github_pat_\u2026)", type: "password", autocomplete: "off" });
    const err = h("div", { class: "ghs-error" });
    const go = button("Connect", "btn primary", async () => {
      err.textContent = "";
      go.disabled = true;
      try {
        await connectToken(input.value);
      } catch (e) {
        err.textContent = e instanceof Error ? e.message : String(e);
      } finally {
        go.disabled = false;
      }
    });
    input.onkeydown = (e) => e.key === "Enter" && go.click();
    return card(
      h("div", { class: "ghs-title" }, "Connect your GitHub account"),
      h(
        "ol",
        { class: "ghs-steps" },
        h(
          "li",
          {},
          button("Create a token on GitHub \u2197", "btn sm", () => ctx.host.openExternal(NEW_TOKEN_URL)),
          h("span", { class: "ghs-muted inline" }, " Everything is filled in: scroll down and click "),
          h("b", {}, "Generate token"),
          h("span", { class: "ghs-muted inline" }, ", then copy it.")
        ),
        h("li", {}, h("div", { class: "ghs-row" }, input, go))
      ),
      err,
      h("p", { class: "ghs-fine" }, 'The token stays on this computer and is only sent to GitHub. It needs the "repo" scope to read and write issues and files in your private repos. You can revoke it any time in GitHub \u2192 Settings \u2192 Developer settings.')
    );
  }
  function accountCard() {
    return card(
      h(
        "div",
        { class: "ghs-account" },
        h("img", { src: user.avatar_url, alt: "" }),
        h("div", {}, h("div", { class: "ghs-title" }, user.name || user.login), h("div", { class: "ghs-muted" }, `@${user.login} \xB7 connected`)),
        button("Disconnect", "btn sm ghost", signOut)
      )
    );
  }
  function projectsCard() {
    const projects = [...data().projects].sort((a, b) => a.order - b.order);
    const rows = projects.map((p) => {
      const link = linkOf(p.id);
      const rt = runtime.get(p.id);
      const swatch = h("span", { class: "ghs-swatch", style: `background:${p.color}` }, p.name.charAt(0).toUpperCase());
      const name = h("div", { class: "ghs-pname" }, p.name, h("span", { class: "ghs-key" }, p.key));
      if (!link) {
        return h(
          "div",
          { class: "ghs-prow" },
          swatch,
          h("div", { class: "grow" }, name, h("div", { class: "ghs-muted small" }, "Only on this computer")),
          button("Connect to GitHub", "btn sm", () => {
            panel = { kind: "connect", projectId: p.id };
            changed();
          })
        );
      }
      const status = rt?.state === "syncing" ? h("span", { class: "ghs-status" }, "\u27F3 Syncing\u2026") : link.error ? h("span", { class: "ghs-status error" }, `\u26A0 ${link.error}`) : link.lastSync ? h("span", { class: "ghs-status ok" }, `\u2713 Synced ${ago(link.lastSync)}`) : h("span", { class: "ghs-status" }, "Waiting for the first sync\u2026");
      const pend = gh ? pendingTotal(new LinkSync(ctx, gh, link, saveLinks).pending()) : 0;
      const inc = incoming.get(p.id) ?? 0;
      const waiting = rt?.state !== "syncing" && (pend || inc) ? h("div", { class: "ghs-waiting" }, [pend && `${pend} change${pend === 1 ? "" : "s"} to send`, inc && `${inc} new on GitHub`].filter(Boolean).join(" \xB7 ")) : "";
      const repoA = h("a", { href: link.repoUrl, target: "_blank", rel: "noreferrer" }, link.repo);
      repoA.onclick = (e) => {
        e.preventDefault();
        void ctx.host.openExternal(link.repoUrl);
      };
      const notices = link.notices.length ? h("details", { class: "ghs-notices" }, h("summary", {}, `Recent activity (${link.notices.length})`), h("ul", {}, ...link.notices.slice(0, 8).map((n) => h("li", {}, n)))) : "";
      return h(
        "div",
        { class: "ghs-prow linked" },
        swatch,
        h(
          "div",
          { class: "grow" },
          name,
          h("div", { class: "ghs-muted small" }, "\u21C4 ", repoA, link.readOnly ? h("span", { class: "ghs-badge" }, "read-only") : ""),
          status,
          waiting,
          notices
        ),
        h(
          "div",
          { class: "ghs-actions" },
          button("Sync now", pend || inc || link.error ? "btn sm primary" : "btn sm", () => syncAll(p.id)),
          button("Stop syncing", "btn sm ghost", () => disconnect(p.id))
        )
      );
    });
    return card(
      h(
        "div",
        { class: "ghs-row between" },
        h("div", { class: "ghs-title" }, "Projects"),
        button("Open a project from GitHub\u2026", "btn sm primary", () => {
          panel = { kind: "open" };
          changed();
        })
      ),
      ...rows,
      rows.length ? "" : h("div", { class: "ghs-muted" }, "No projects yet.")
    );
  }
  function repoPicker(onPick, filter) {
    const wrap = h("div", { class: "ghs-picker" });
    const search = h("input", { class: "ghs-input", placeholder: "Search your repositories\u2026" });
    const list = h("div", { class: "ghs-repos" }, h("div", { class: "ghs-muted" }, "Loading repositories\u2026"));
    wrap.append(search, list);
    let all = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((r) => (!filter || filter(r)) && (!q || r.full_name.toLowerCase().includes(q))).slice(0, 60);
      list.replaceChildren(
        ...shown.map((r) => {
          const row = h(
            "button",
            { class: "ghs-repo", type: "button" },
            h("span", { class: "ghs-repo-name" }, r.full_name),
            h("span", { class: "ghs-badge" }, r.private ? "private" : "public"),
            r.permissions && !r.permissions.push ? h("span", { class: "ghs-badge" }, "read-only") : ""
          );
          row.onclick = () => onPick(r);
          return row;
        })
      );
      if (!shown.length) list.append(h("div", { class: "ghs-muted" }, q ? "No matching repository." : "No repositories."));
    };
    search.oninput = draw;
    repos().then((r) => {
      all = r;
      draw();
      search.focus();
    }).catch((e) => list.replaceChildren(h("div", { class: "ghs-error" }, e.message)));
    return wrap;
  }
  function connectProjectPanel(projectId) {
    const project = data().projects.find((p) => p.id === projectId);
    if (!project) return "";
    const storyCount = data().stories.filter((s) => s.projectId === projectId).length;
    const err = h("div", { class: "ghs-error" });
    const fail = (e) => err.textContent = e instanceof Error ? e.message : String(e);
    const close = button("Cancel", "btn sm ghost", () => {
      panel = { kind: "none" };
      changed();
    });
    const owner = h("select", { class: "ghs-input" }, h("option", { value: "" }, user.login));
    orgs().then((os) => os.forEach((o) => owner.append(h("option", { value: o }, o)))).catch(() => {
    });
    const name = h("input", { class: "ghs-input grow", value: `boardpond-${project.key.toLowerCase()}` });
    const create = button("Create private repo & connect", "btn primary sm", async () => {
      err.textContent = "";
      create.disabled = true;
      try {
        await createRepoAndConnect(projectId, owner.value || null, name.value.trim());
      } catch (e) {
        fail(e);
      } finally {
        create.disabled = false;
      }
    });
    const mode = h(
      "select",
      { class: "ghs-input" },
      h("option", { value: "open" }, "Bring in its open issues"),
      h("option", { value: "all" }, "Bring in all issues (open and closed)"),
      h("option", { value: "none" }, "Only issues created from now on")
    );
    const picker = repoPicker(async (r) => {
      err.textContent = "";
      if (r.permissions && !r.permissions.push) {
        const ok = await ctx.ui.confirm({ title: "Read-only repository", message: `You can't push to ${r.full_name}, so changes made here won't reach GitHub. Connect anyway?`, confirmLabel: "Connect" });
        if (!ok) return;
      }
      try {
        await connectProject(projectId, r, mode.value);
      } catch (e) {
        fail(e);
      }
    });
    return card(
      h("div", { class: "ghs-row between" }, h("div", { class: "ghs-title" }, `Connect \u201C${project.name}\u201D to GitHub`), close),
      storyCount ? h("p", { class: "ghs-note" }, `Its ${storyCount} ${storyCount === 1 ? "story becomes an issue" : "stories become issues"}. Story IDs switch to the issue numbers (e.g. ${project.key}-12 \u2192 ${project.key}-#), so they can never clash with a teammate's.`) : "",
      h("div", { class: "ghs-sub" }, "A new private repository (recommended)"),
      h("div", { class: "ghs-row" }, owner, h("span", { class: "ghs-muted" }, "/"), name, create),
      h("div", { class: "ghs-sub" }, "Or a repository you already have"),
      h("div", { class: "ghs-row" }, h("span", { class: "ghs-muted small" }, "Existing issues:"), mode),
      picker,
      err
    );
  }
  function openPanel() {
    const err = h("div", { class: "ghs-error" });
    const close = button("Cancel", "btn sm ghost", () => {
      panel = { kind: "none" };
      changed();
    });
    const picker = repoPicker(
      async (r) => {
        err.textContent = "";
        try {
          await openProject(r);
        } catch (e) {
          err.textContent = e instanceof Error ? e.message : String(e);
        }
      },
      (r) => !links.some((l) => l.repo.toLowerCase() === r.full_name.toLowerCase())
    );
    return card(
      h("div", { class: "ghs-row between" }, h("div", { class: "ghs-title" }, "Open a project from GitHub"), close),
      h("p", { class: "ghs-muted" }, "Pick the repository a teammate connected their project to. It opens as a project here; press Sync whenever you want to send your changes and get theirs."),
      picker,
      err
    );
  }
}
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "value" && "value" in el) el.value = v;
    else el.setAttribute(k, v);
  }
  el.append(...children);
  return el;
}
function button(label, cls, onClick) {
  const b = h("button", { class: cls, type: "button" }, label);
  b.onclick = () => void onClick();
  return b;
}
var card = (...children) => h("div", { class: "ghs-card" }, ...children);
function ago(t) {
  const s = Math.round((Date.now() - t) / 1e3);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}
function style() {
  return h(
    "style",
    {},
    `.ghs{padding:28px 32px 56px;max-width:820px;margin:0 auto}
.ghs h1{font-size:22px;margin:0 0 6px;letter-spacing:-.02em}
.ghs-muted{color:var(--muted);font-size:13.5px;margin:2px 0}
.ghs-muted.small,.ghs .small{font-size:12.5px}
.ghs-muted.inline{margin:0}
.ghs-card{border:1px solid var(--border);background:var(--surface);border-radius:12px;padding:16px;margin-top:14px;display:flex;flex-direction:column;gap:10px}
.ghs-title{font-weight:650;font-size:14.5px}
.ghs-sub{font-weight:600;font-size:13px;margin-top:6px;color:var(--text-2)}
.ghs-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ghs-row.between{justify-content:space-between}
.ghs .grow{flex:1;min-width:0}
.ghs-input{height:34px;border:1px solid var(--border-strong);border-radius:8px;padding:0 10px;background:var(--page);color:var(--text);font:inherit;font-size:13px}
.ghs-input:focus{outline:0;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.ghs-steps{margin:0;padding-left:20px;font-size:13.5px;line-height:1.6;display:flex;flex-direction:column;gap:10px}
.ghs-steps li::marker{color:var(--muted);font-weight:600}
.ghs-error{color:var(--danger);font-size:13px;white-space:pre-wrap}
.ghs-error:empty{display:none}
.ghs-fine{font-size:12px;color:var(--muted);margin:0}
.ghs-note{font-size:13px;margin:0;padding:8px 10px;border-radius:8px;background:var(--accent-soft);color:var(--text-2)}
.ghs-account{display:flex;gap:12px;align-items:center}
.ghs-account img{width:36px;height:36px;border-radius:50%}
.ghs-account>div{flex:1;min-width:0}
.ghs-prow{display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--border)}
.ghs-prow:first-of-type{border-top:0}
.ghs-swatch{width:28px;height:28px;border-radius:8px;color:#fff;display:grid;place-items:center;font-weight:700;font-size:13px;flex-shrink:0}
.ghs-pname{font-weight:600;display:flex;gap:8px;align-items:center}
.ghs-key{font-family:var(--mono);font-size:11px;color:var(--muted);font-weight:500}
.ghs-status{font-size:12.5px;color:var(--muted);display:block;margin-top:2px}
.ghs-status.ok{color:#30a46c}
.ghs-waiting{font-size:12px;color:var(--accent,#5b5bd6);font-weight:550;margin-top:2px}
.ghs-status.error{color:var(--danger)}
.ghs-actions{display:flex;gap:6px;flex-shrink:0}
.ghs a{color:var(--accent-text);text-decoration:none}
.ghs a:hover{text-decoration:underline}
.ghs-badge{font-size:11px;font-weight:600;padding:1px 7px;border-radius:99px;background:var(--active);color:var(--muted);margin-left:6px}
.ghs-picker{display:flex;flex-direction:column;gap:6px}
.ghs-repos{max-height:300px;overflow:auto;border:1px solid var(--border);border-radius:8px}
.ghs-repos>.ghs-muted,.ghs-repos>.ghs-error{padding:10px}
.ghs-repo{display:flex;align-items:center;gap:6px;width:100%;padding:8px 10px;border-top:1px solid var(--border);text-align:left;font-size:13.5px}
.ghs-repo:first-child{border-top:0}
.ghs-repo:hover{background:var(--hover)}
.ghs-repo-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ghs-notices{font-size:12.5px;color:var(--muted);margin-top:4px}
.ghs-notices summary{cursor:pointer}
.ghs-notices ul{margin:4px 0 0;padding-left:18px}`
  );
}
export {
  activate
};
