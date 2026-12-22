/**
 * Small GitHub REST client (fetch only, works in the app's webview: api.github.com allows CORS).
 */

export const DEFAULT_API = 'https://api.github.com';

/** Opens GitHub's "new token" page with the name and the `repo` scope already filled in. */
export const NEW_TOKEN_URL =
  'https://github.com/settings/tokens/new?description=Boardpond%20sync&scopes=repo';

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export interface GhUser {
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
}

export interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  description: string | null;
  owner: { login: string };
  permissions?: { admin?: boolean; push?: boolean; pull?: boolean };
  has_issues: boolean;
  updated_at: string;
  node_id?: string;
  default_branch?: string;
}

export interface GhLabel {
  name: string;
  color: string;
  node_id?: string;
}

export interface GhMilestone {
  number: number;
  title: string;
  description: string | null;
  due_on: string | null;
  state: 'open' | 'closed';
  updated_at: string;
  node_id?: string;
}

export interface GhIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  state_reason?: 'completed' | 'not_planned' | 'reopened' | 'duplicate' | null;
  labels: (string | { name: string })[];
  milestone: { number: number } | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
  sub_issues_summary?: { total: number; completed: number };
  /** API URL of the parent issue (sub-issues); null when it has none. Missing on older GitHub Enterprise servers. */
  parent_issue_url?: string | null;
  user?: { login: string } | null;
  /** GraphQL id (used for batched writes). */
  node_id?: string;
}

/** The parent issue number from parent_issue_url, if the parent is in the same repo; undefined when the field is missing. */
export function parentFromIssue(i: GhIssue, repo: string): number | null | undefined {
  if (i.parent_issue_url === undefined) return undefined;
  if (!i.parent_issue_url) return null;
  const m = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(i.parent_issue_url);
  return m && m[1].toLowerCase() === repo.toLowerCase() ? Number(m[2]) : null;
}

export interface GhContent {
  type: 'file' | 'dir';
  name: string;
  path: string;
  sha: string;
  content?: string;
  encoding?: string;
}

const utf8ToBase64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
export const bytesToBase64 = (bytes: Uint8Array) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
export const base64ToBytes = (b64: string) => {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};
const base64ToUtf8 = (b64: string) => {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
};

const enc = encodeURIComponent;

export class GitHub {
  /** Server time of the last response (for `since` without trusting the local clock). */
  serverDate: number | null = null;
  /** Remaining requests this hour, from the last response. */
  rateRemaining: number | null = null;
  rateReset: number | null = null;

  /** ETag cache for GETs: GitHub doesn't count "304 Not Modified" answers against the rate limit. */
  private etags = new Map<string, { etag: string; text: string; headers: Headers }>();

  /** GitHub's clock if we've heard from it, else ours. */
  now() {
    return this.serverDate ?? Date.now();
  }

  constructor(
    private token: string,
    private api = DEFAULT_API,
    /** Give up on a request after this long, so a hung connection can't stall syncing. */
    private timeoutMs = 30_000,
  ) {}

  async request<T>(method: string, path: string, body?: unknown, opts: { allow404?: boolean } = {}): Promise<{ data: T; headers: Headers }> {
    const url = path.startsWith('http') ? path : this.api + path;
    let res: Response;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      res = await fetch(url, {
        signal: abort.signal,
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(method === 'GET' && this.etags.has(url) ? { 'If-None-Match': this.etags.get(url)!.etag } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch {
      throw new GitHubError(abort.signal.aborted ? 'GitHub took too long to answer. Press Sync to try again.' : "Can't reach GitHub. Check your internet connection.", 0);
    } finally {
      clearTimeout(timer);
    }
    const date = res.headers.get('date');
    if (date) this.serverDate = Date.parse(date);
    const rem = res.headers.get('x-ratelimit-remaining');
    if (rem != null) this.rateRemaining = Number(rem);
    const reset = res.headers.get('x-ratelimit-reset');
    if (reset != null) this.rateReset = Number(reset) * 1000;
    if (res.status === 304 && this.etags.has(url)) {
      const hit = this.etags.get(url)!;
      return { data: (hit.text ? safeJson(hit.text) : null) as T, headers: hit.headers };
    }
    if (res.status === 404 && opts.allow404) return { data: null as T, headers: res.headers };
    if (res.status === 204) return { data: null as T, headers: res.headers };
    const text = await res.text();
    const json = text ? safeJson(text) : null;
    const etag = res.headers.get('etag');
    if (method === 'GET' && res.ok && etag) this.etags.set(url, { etag, text, headers: res.headers });
    if (method !== 'GET') this.etags.clear(); // our own write: don't trust cached reads
    if (!res.ok) {
      const msg = (json as { message?: string } | null)?.message ?? res.statusText;
      if (res.status === 401) throw new GitHubError('GitHub rejected the token (expired or revoked). Connect again with a new token.', 401, json);
      if ((res.status === 403 || res.status === 429) && this.rateRemaining === 0)
        throw new GitHubError(`GitHub rate limit reached; try again after ${new Date(this.rateReset ?? Date.now()).toLocaleTimeString()}.`, 429, json);
      throw new GitHubError(`GitHub: ${msg} (${res.status})`, res.status, json);
    }
    return { data: json as T, headers: res.headers };
  }

  /** GET every page of a list endpoint. */
  async all<T>(path: string, max = 5000): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path + (path.includes('?') ? '&' : '?') + 'per_page=100';
    while (next && out.length < max) {
      const { data, headers }: { data: T[]; headers: Headers } = await this.request<T[]>('GET', next);
      out.push(...(data ?? []));
      next = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1] ?? null;
    }
    return out;
  }

  /* ---------------------------------- account --------------------------------- */

  async user() {
    return (await this.request<GhUser>('GET', '/user')).data;
  }
  async orgs() {
    return this.all<{ login: string; avatar_url: string }>('/user/orgs');
  }
  async repos() {
    return this.all<GhRepo>('/user/repos?sort=updated&affiliation=owner,collaborator,organization_member', 1000);
  }
  async repo(full: string) {
    return (await this.request<GhRepo>('GET', `/repos/${full}`)).data;
  }
  async createRepo(owner: string | null, name: string, description: string) {
    const body = { name, description, private: true, auto_init: true, has_issues: true };
    const path = owner ? `/orgs/${enc(owner)}/repos` : '/user/repos';
    return (await this.request<GhRepo>('POST', path, body)).data;
  }

  /* ---------------------------------- issues ---------------------------------- */

  async issuesSince(repo: string, since: string | null) {
    const q = `/repos/${repo}/issues?state=all&sort=updated&direction=asc${since ? `&since=${enc(since)}` : ''}`;
    return (await this.all<GhIssue>(q, 20000)).filter((i) => !i.pull_request);
  }
  async createIssue(repo: string, body: { title: string; body: string; labels: string[]; milestone: number | null }) {
    return (await this.request<GhIssue>('POST', `/repos/${repo}/issues`, body)).data;
  }
  async updateIssue(repo: string, n: number, patch: Record<string, unknown>) {
    return (await this.request<GhIssue>('PATCH', `/repos/${repo}/issues/${n}`, patch)).data;
  }
  /** Parent issue number of a sub-issue (null when it has none, or the parent is in another repo). */
  async parentOf(repo: string, n: number): Promise<number | null> {
    const { data } = await this.request<{ number: number; repository_url?: string; html_url?: string } | null>(
      'GET',
      `/repos/${repo}/issues/${n}/parent`,
      undefined,
      { allow404: true },
    );
    if (!data) return null;
    const sameRepo = data.html_url ? data.html_url.toLowerCase().includes(`/${repo.toLowerCase()}/issues/`) : true;
    return sameRepo ? data.number : null;
  }
  async addSubIssue(repo: string, parent: number, childId: number) {
    await this.request('POST', `/repos/${repo}/issues/${parent}/sub_issues`, { sub_issue_id: childId, replace_parent: true });
  }
  async removeSubIssue(repo: string, parent: number, childId: number) {
    await this.request('DELETE', `/repos/${repo}/issues/${parent}/sub_issue`, { sub_issue_id: childId }, { allow404: true });
  }

  /* ----------------------------- labels & milestones ---------------------------- */

  async labels(repo: string) {
    return this.all<GhLabel>(`/repos/${repo}/labels`);
  }
  async createLabel(repo: string, name: string, color: string, description = ''): Promise<GhLabel | null> {
    try {
      return (await this.request<GhLabel>('POST', `/repos/${repo}/labels`, { name, color: color.replace('#', ''), description })).data;
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 422)) throw e; // already exists
      return null;
    }
  }
  async label(repo: string, name: string): Promise<GhLabel | null> {
    return (await this.request<GhLabel | null>('GET', `/repos/${repo}/labels/${enc(name)}`, undefined, { allow404: true })).data;
  }
  async updateLabel(repo: string, name: string, patch: { new_name?: string; color?: string }) {
    const body = { ...patch, ...(patch.color ? { color: patch.color.replace('#', '') } : {}) };
    try {
      await this.request('PATCH', `/repos/${repo}/labels/${enc(name)}`, body);
      return true;
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) return false;
      throw e;
    }
  }
  async deleteLabel(repo: string, name: string) {
    await this.request('DELETE', `/repos/${repo}/labels/${enc(name)}`, undefined, { allow404: true });
  }
  async milestones(repo: string) {
    return this.all<GhMilestone>(`/repos/${repo}/milestones?state=all`);
  }
  async createMilestone(repo: string, m: { title: string; description: string; due_on?: string | null }) {
    return (await this.request<GhMilestone>('POST', `/repos/${repo}/milestones`, m)).data;
  }
  async updateMilestone(repo: string, n: number, m: Record<string, unknown>) {
    return (await this.request<GhMilestone>('PATCH', `/repos/${repo}/milestones/${n}`, m)).data;
  }
  async deleteMilestone(repo: string, n: number) {
    await this.request('DELETE', `/repos/${repo}/milestones/${n}`, undefined, { allow404: true });
  }

  /* ---------------------------------- files ----------------------------------- */

  /** The commit a branch points to, or null for an empty repository. */
  async head(repo: string, branch: string): Promise<string | null> {
    try {
      const { data } = await this.request<{ object: { sha: string } } | null>('GET', `/repos/${repo}/git/ref/heads/${enc(branch)}`, undefined, { allow404: true });
      return data?.object?.sha ?? null;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 409) return null; // "Git Repository is empty."
      throw e;
    }
  }
  /** Files in a folder, at a commit (`ref`) or on the default branch. */
  async listDir(repo: string, path: string, ref?: string): Promise<GhContent[]> {
    const { data } = await this.request<GhContent[] | GhContent | null>('GET', `/repos/${repo}/contents/${path}${ref ? `?ref=${ref}` : ''}`, undefined, { allow404: true });
    return Array.isArray(data) ? data.filter((f) => f.type === 'file') : [];
  }
  async readFile(repo: string, path: string, ref?: string): Promise<{ text: string; sha: string } | null> {
    const { data } = await this.request<GhContent | null>('GET', `/repos/${repo}/contents/${path}${ref ? `?ref=${ref}` : ''}`, undefined, { allow404: true });
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    return { text: data.content ? base64ToUtf8(data.content) : '', sha: data.sha };
  }
  /** A file's bytes. Files over 1 MB come without content from the contents API: read them as a git blob. */
  async readBinary(repo: string, path: string, ref?: string): Promise<Uint8Array | null> {
    const p = path.split('/').map(enc).join('/');
    const { data } = await this.request<GhContent | null>('GET', `/repos/${repo}/contents/${p}${ref ? `?ref=${ref}` : ''}`, undefined, { allow404: true });
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    if (data.content) return base64ToBytes(data.content);
    const blob = await this.request<{ content: string; encoding: string }>('GET', `/repos/${repo}/git/blobs/${data.sha}`);
    return base64ToBytes(blob.data.content);
  }
  /** Create or update a file. `sha` must be the current one when updating; GitHub refuses (409) if it changed. */
  async writeFile(repo: string, path: string, text: string, message: string, sha?: string): Promise<string> {
    const { data } = await this.request<{ content: { sha: string } }>('PUT', `/repos/${repo}/contents/${path}`, {
      message,
      content: utf8ToBase64(text),
      ...(sha ? { sha } : {}),
    });
    return data.content.sha;
  }
  async deleteFile(repo: string, path: string, sha: string, message: string) {
    await this.request('DELETE', `/repos/${repo}/contents/${path}`, { message, sha }, { allow404: true });
  }

  /* --------------------------------- GraphQL ---------------------------------- */

  /** GraphQL endpoint for this API base (api.github.com → /graphql; GitHub Enterprise /api/v3 → /api/graphql). */
  private graphqlUrl() {
    return /\/api\/v3\/?$/.test(this.api) ? this.api.replace(/\/api\/v3\/?$/, '/api/graphql') : `${this.api.replace(/\/$/, '')}/graphql`;
  }

  /**
   * One GraphQL request. Several mutations in one document run one after the other; one that fails doesn't
   * stop the others, so the answer has both `data` (per alias, null where it failed) and `errors`.
   */
  async graphql<T = Record<string, unknown>>(query: string, variables: Record<string, unknown> = {}): Promise<{ data: T | null; errors: GqlError[] }> {
    const { data } = await this.request<{ data?: T | null; errors?: GqlError[] }>('POST', this.graphqlUrl(), { query, variables });
    const errors = data?.errors ?? [];
    if (!data?.data && errors.length) {
      const msg = errors.map((e) => e.message).join('; ');
      throw new GitHubError(`GitHub: ${msg}`, /rate limit/i.test(msg) ? 429 : 400, errors);
    }
    return { data: data?.data ?? null, errors };
  }
}

export interface GqlError {
  message: string;
  type?: string;
  path?: (string | number)[];
}

/** Git's id for a file's content (what the contents API calls `sha`), so we know it without asking. */
export async function gitBlobSha(content: string | Uint8Array): Promise<string> {
  const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export { utf8ToBase64 };

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}

/** True for GitHub's "the file changed under you" answers to a write. */
export const isStale = (e: unknown) => e instanceof GitHubError && (e.status === 409 || (e.status === 422 && /sha/i.test(JSON.stringify(e.body ?? ''))));
