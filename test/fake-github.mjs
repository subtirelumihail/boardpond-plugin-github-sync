// A small in-memory imitation of the GitHub REST API: just the endpoints the plugin uses, with GitHub's
// behaviour where it matters (shared issue numbers, 1-second timestamps, `since`, pagination, sha checks on
// files, sub-issues, label renames). Used by the end-to-end tests; run on its own with:
//   node test/fake-github.mjs 4555
import http from 'node:http';
import crypto from 'node:crypto';

export function createFakeGitHub() {
  const users = {
    'alice-token': { login: 'alice', name: 'Alice', avatar_url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', html_url: 'https://github.com/alice' },
    'bob-token': { login: 'bob', name: 'Bob', avatar_url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', html_url: 'https://github.com/bob' },
    'carol-token': { login: 'carol', name: 'Carol (read-only)', avatar_url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', html_url: 'https://github.com/carol' },
  };
  const repos = new Map(); // full_name -> repo state
  let clock = Date.now();
  // GitHub timestamps have 1-second precision.
  const stamp = () => new Date(Math.floor((clock = Math.max(clock + 1, Date.now())) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  let ids = 1000;
  const log = [];
  /** Failures to inject: { method, path (RegExp), mode: 'error' (HTTP 502) | 'drop' (do it, then drop the connection) | 'hang' (do it, never answer), skip?: n matching requests to let through first }. */
  const faults = [];

  function makeRepo(owner, name, collaborators = []) {
    const full = `${owner}/${name}`;
    const r = {
      id: ids++,
      name,
      full_name: full,
      owner: { login: owner },
      private: true,
      html_url: `https://github.com/${full}`,
      description: '',
      has_issues: true,
      updated_at: stamp(),
      collaborators: new Map([[owner, 'push'], ...collaborators]),
      nextNumber: 1,
      issues: new Map(),
      labels: new Map(),
      milestones: new Map(),
      nextMilestone: 1,
      files: new Map(),
      parent: new Map(), // child number -> parent number
      head: null, // commit the default branch points to (null: empty repository)
      commits: 0,
    };
    repos.set(full.toLowerCase(), r);
    return r;
  }

  const repoJson = (r, login) => ({
    id: r.id,
    node_id: `R_${r.id}`,
    default_branch: 'main',
    name: r.name,
    full_name: r.full_name,
    owner: r.owner,
    private: r.private,
    html_url: r.html_url,
    description: r.description,
    has_issues: r.has_issues,
    updated_at: r.updated_at,
    permissions: { admin: r.owner.login === login, push: r.collaborators.get(login) === 'push', pull: true },
  });
  const issueJson = (r, i) => ({
    id: i.id,
    node_id: `I_${i.id}`,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    state_reason: i.state_reason,
    labels: i.labels.map((n) => ({ name: n, color: r.labels.get(n.toLowerCase())?.color ?? 'ededed' })),
    milestone: i.milestone ? { number: i.milestone } : null,
    html_url: `${r.html_url}/issues/${i.number}`,
    user: { login: i.author ?? r.owner.login },
    created_at: i.created_at,
    updated_at: i.updated_at,
    parent_issue_url: r.parent.has(i.number) ? `https://api.github.com/repos/${r.full_name}/issues/${r.parent.get(i.number)}` : null,
    sub_issues_summary: { total: [...r.parent.values()].filter((p) => p === i.number).length, completed: 0 },
  });
  // Git's blob id, like GitHub's contents API `sha`.
  // Files are kept as bytes (`buf`); `text` is their UTF-8 reading, for the tests.
  const file = (buf) => ({ buf, get text() { return buf.toString('utf8'); }, sha: sha(buf) });
  const sha = (content) => {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])).digest('hex');
  };
  const commit = (r) => {
    r.commits++;
    r.head = crypto.randomBytes(20).toString('hex');
    return r.head;
  };
  const stats = { graphqlWrites: 0, graphqlReads: 0, restWrites: 0, staleCommits: 0 };

  function ensureLabels(r, names) {
    return names.map((n) => {
      const hit = r.labels.get(n.toLowerCase());
      if (hit) return hit.name;
      r.labels.set(n.toLowerCase(), { name: n, color: 'ededed', description: '', node_id: `LA_${ids++}` });
      return n;
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Link, Date, ETag, X-RateLimit-Remaining, X-RateLimit-Reset',
        Date: new Date().toUTCString(),
        'X-RateLimit-Remaining': '4999',
        ...headers,
      });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, X-GitHub-Api-Version, If-None-Match',
      });
      return res.end();
    }
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    log.push(`${req.method} ${url.pathname}${url.search}`);
    let fault = faults.findIndex((f) => f.method === req.method && f.path.test(url.pathname));
    if (fault >= 0 && faults[fault].skip > 0) {
      faults[fault].skip--; // let this many matching requests through first
      fault = -1;
    }
    if (fault >= 0) {
      const [f] = faults.splice(fault, 1);
      if (f.mode === 'error') return send(502, { message: 'Server Error' });
      if (f.mode === 'hang') {
        // Do the work, never answer (the client times out).
        res.writeHead = () => res;
        res.end = () => res;
      } else {
      // 'drop': do the work, but the client never hears back.
      const realEnd = res.end.bind(res);
      res.writeHead = () => res;
      res.end = () => {
        req.socket.destroy();
        return res;
      };
      void realEnd;
      }
    }
    const user = users[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
    if (!user) return send(401, { message: 'Bad credentials' });
    const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const paginate = (items) => {
      const per = Number(url.searchParams.get('per_page') ?? 30);
      const page = Number(url.searchParams.get('page') ?? 1);
      const slice = items.slice((page - 1) * per, page * per);
      const headers = {};
      if (page * per < items.length) {
        const next = new URL(req.url, `http://${req.headers.host}`);
        next.searchParams.set('page', String(page + 1));
        headers.Link = `<${next}>; rel="next"`;
      }
      return send(200, slice, headers);
    };

    // ---- account
    if (req.method === 'GET' && url.pathname === '/user') return send(200, user);
    if (req.method === 'GET' && url.pathname === '/user/orgs') return send(200, []);
    if (req.method === 'GET' && url.pathname === '/user/repos')
      return paginate([...repos.values()].filter((r) => r.collaborators.has(user.login)).map((r) => repoJson(r, user.login)));
    if (req.method === 'POST' && url.pathname === '/user/repos') {
      if (repos.has(`${user.login}/${body.name}`.toLowerCase())) return send(422, { message: 'name already exists on this account' });
      const r = makeRepo(user.login, body.name);
      r.description = body.description ?? '';
      if (body.auto_init) {
        r.files.set('README.md', file(Buffer.from(`# ${body.name}\n`)));
        commit(r);
      }
      return send(201, repoJson(r, user.login));
    }

    if (req.method === 'POST' && url.pathname === '/graphql') return graphql(user, body, send);
    if (req.method !== 'GET') stats.restWrites++;

    if (p[0] !== 'repos') return send(404, { message: 'Not Found' });
    const r = repos.get(`${p[1]}/${p[2]}`.toLowerCase());
    if (!r || !r.collaborators.has(user.login)) return send(404, { message: 'Not Found' });
    const canPush = r.collaborators.get(user.login) === 'push';
    const write = req.method !== 'GET';
    if (write && !canPush) return send(403, { message: 'Must have push access to repository' });
    const rest = p.slice(3);
    const touch = (i) => (i.updated_at = stamp());

    if (!rest.length && req.method === 'GET') return send(200, repoJson(r, user.login));

    // ---- git blobs (files over 1 MB)
    if (rest[0] === 'git' && rest[1] === 'blobs' && req.method === 'GET') {
      const f = [...r.files.values()].find((x) => x.sha === rest[2]);
      if (!f) return send(404, { message: 'Not Found' });
      return send(200, { sha: f.sha, size: f.buf.length, encoding: 'base64', content: f.buf.toString('base64') });
    }

    // ---- branch head
    if (rest[0] === 'git' && rest[1] === 'ref' && rest[2] === 'heads' && req.method === 'GET') {
      if (!r.head) return send(409, { message: 'Git Repository is empty.' });
      return send(200, { ref: `refs/heads/${rest[3]}`, object: { sha: r.head, type: 'commit' } });
    }

    // ---- issues
    if (rest[0] === 'issues') {
      if (rest.length === 1 && req.method === 'GET') {
        const since = url.searchParams.get('since');
        let list = [...r.issues.values()];
        if (since) list = list.filter((i) => i.updated_at >= since);
        list.sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.number - b.number));
        return paginate(list.map((i) => issueJson(r, i)));
      }
      if (rest.length === 1 && req.method === 'POST') {
        const t = stamp();
        const i = {
          id: ids++,
          number: r.nextNumber++,
          title: body.title,
          body: body.body ?? null,
          state: 'open',
          state_reason: null,
          labels: ensureLabels(r, body.labels ?? []),
          milestone: body.milestone ?? null,
          author: user.login,
          created_at: t,
          updated_at: t,
        };
        r.issues.set(i.number, i);
        return send(201, issueJson(r, i));
      }
      const n = Number(rest[1]);
      const i = r.issues.get(n);
      if (!i) return send(404, { message: 'Not Found' });
      if (rest.length === 2 && req.method === 'GET') return send(200, issueJson(r, i));
      if (rest.length === 2 && req.method === 'PATCH') {
        if ('title' in body) i.title = body.title;
        if ('body' in body) i.body = body.body;
        if ('labels' in body) i.labels = ensureLabels(r, body.labels);
        if ('milestone' in body) i.milestone = body.milestone;
        if ('state' in body) {
          i.state = body.state;
          i.state_reason = body.state === 'closed' ? (body.state_reason ?? 'completed') : body.state_reason === null ? null : 'reopened';
        }
        touch(i);
        return send(200, issueJson(r, i));
      }
      if (rest[2] === 'parent' && req.method === 'GET') {
        const parent = r.parent.get(n);
        return parent ? send(200, issueJson(r, r.issues.get(parent))) : send(404, { message: 'Not Found' });
      }
      if (rest[2] === 'sub_issues' && req.method === 'POST') {
        const child = [...r.issues.values()].find((x) => x.id === body.sub_issue_id);
        if (!child) return send(422, { message: 'Validation Failed' });
        const old = r.parent.get(child.number);
        if (old && !body.replace_parent) return send(422, { message: 'Issue may not contain duplicate sub-issues' });
        r.parent.set(child.number, n);
        touch(child);
        touch(i);
        if (old && r.issues.get(old)) touch(r.issues.get(old));
        return send(201, issueJson(r, i));
      }
      if (rest[2] === 'sub_issue' && req.method === 'DELETE') {
        const child = [...r.issues.values()].find((x) => x.id === body.sub_issue_id);
        if (!child || r.parent.get(child.number) !== n) return send(404, { message: 'Not Found' });
        r.parent.delete(child.number);
        touch(child);
        touch(i);
        return send(200, issueJson(r, child));
      }
    }

    // ---- labels
    if (rest[0] === 'labels') {
      if (rest.length === 1 && req.method === 'GET') return paginate([...r.labels.values()]);
      if (rest.length === 1 && req.method === 'POST') {
        if (r.labels.has(body.name.toLowerCase())) return send(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        r.labels.set(body.name.toLowerCase(), { name: body.name, color: body.color, description: body.description ?? '', node_id: `LA_${ids++}` });
        return send(201, r.labels.get(body.name.toLowerCase()));
      }
      const name = rest[1];
      const l = r.labels.get(name.toLowerCase());
      if (!l) return send(404, { message: 'Not Found' });
      if (req.method === 'PATCH') {
        if (body.new_name && body.new_name.toLowerCase() !== name.toLowerCase() && r.labels.has(body.new_name.toLowerCase()))
          return send(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        if (body.color) l.color = body.color;
        if (body.new_name) {
          r.labels.delete(name.toLowerCase());
          for (const i of r.issues.values()) i.labels = i.labels.map((x) => (x.toLowerCase() === name.toLowerCase() ? body.new_name : x)); // GitHub doesn't bump updated_at here
          l.name = body.new_name;
          r.labels.set(l.name.toLowerCase(), l);
        }
        return send(200, l);
      }
      if (req.method === 'DELETE') {
        r.labels.delete(name.toLowerCase());
        for (const i of r.issues.values()) i.labels = i.labels.filter((x) => x.toLowerCase() !== name.toLowerCase());
        return send(204);
      }
    }

    // ---- milestones
    if (rest[0] === 'milestones') {
      const mJson = (m) => ({ ...m, due_on: m.due_on ? m.due_on.slice(0, 10) + 'T08:00:00Z' : null });
      if (rest.length === 1 && req.method === 'GET') return paginate([...r.milestones.values()].map(mJson));
      if (rest.length === 1 && req.method === 'POST') {
        if ([...r.milestones.values()].some((m) => m.title === body.title)) return send(422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        if ('due_on' in body && body.due_on === null) return send(422, { message: "Invalid request.\n\nFor 'properties/due_on', nil is not a string." }); // like GitHub
        const m = { node_id: `MI_${ids++}`, number: r.nextMilestone++, title: body.title, description: body.description ?? null, due_on: body.due_on ?? null, state: 'open', updated_at: stamp() };
        r.milestones.set(m.number, m);
        return send(201, mJson(m));
      }
      const m = r.milestones.get(Number(rest[1]));
      if (!m) return send(404, { message: 'Not Found' });
      if (req.method === 'PATCH') {
        for (const k of ['title', 'description', 'due_on', 'state']) if (k in body) m[k] = body[k];
        m.updated_at = stamp();
        return send(200, mJson(m));
      }
      if (req.method === 'DELETE') {
        r.milestones.delete(m.number);
        for (const i of r.issues.values()) if (i.milestone === m.number) i.milestone = null;
        return send(204);
      }
    }

    // ---- contents
    if (rest[0] === 'contents') {
      const path = rest.slice(1).map((x) => decodeURIComponent(x)).join('/');
      const f = r.files.get(path);
      if (req.method === 'GET') {
        if (f) return send(200, { type: 'file', name: path.split('/').pop(), path, sha: f.sha, encoding: 'base64', content: f.buf.length > 1024 * 1024 ? '' : f.buf.toString('base64').replace(/(.{60})/g, '$1\n'), encoding: f.buf.length > 1024 * 1024 ? 'none' : 'base64', size: f.buf.length });
        const kids = [...r.files.entries()].filter(([k]) => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/'));
        if (kids.length) return send(200, kids.map(([k, v]) => ({ type: 'file', name: k.split('/').pop(), path: k, sha: v.sha })));
        return send(404, { message: 'Not Found' });
      }
      if (req.method === 'PUT') {
        if (f && !body.sha) return send(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
        if (f && body.sha !== f.sha) return send(409, { message: `${path} does not match ${body.sha}` });
        if (!f && body.sha) return send(404, { message: 'Not Found' });
        const nf = file(Buffer.from(body.content, 'base64'));
        r.files.set(path, nf);
        commit(r);
        return send(f ? 200 : 201, { content: { path, sha: nf.sha } });
      }
      if (req.method === 'DELETE') {
        if (!f) return send(404, { message: 'Not Found' });
        if (body.sha !== f.sha) return send(409, { message: 'sha does not match' });
        r.files.delete(path);
        commit(r);
        return send(200, { commit: {} });
      }
    }
    return send(404, { message: `Not Found (fake): ${req.method} ${url.pathname}` });
  }

  /* ------------------------------- GraphQL ------------------------------- */
  // Understands exactly the documents the plugin sends: `oN: field(input: $iN) { … }` mutations, and the
  // `nN: issue(number: N) { id }` lookup query.

  const findIssue = (nodeId) => {
    for (const r of repos.values()) for (const i of r.issues.values()) if (`I_${i.id}` === nodeId) return { r, i };
    return null;
  };
  const gqlIssue = (r, i) => ({ id: `I_${i.id}`, databaseId: i.id, number: i.number, url: `${r.html_url}/issues/${i.number}`, createdAt: i.created_at, updatedAt: i.updated_at });
  const labelNamesFor = (r, ids) =>
    (ids ?? []).map((id) => {
      const l = [...r.labels.values()].find((x) => x.node_id === id);
      if (!l) throw new Error(`Could not resolve to a node with the global id of '${id}'`);
      return l.name;
    });
  const milestoneFor = (r, id) => {
    if (id == null) return null;
    const m = [...r.milestones.values()].find((x) => x.node_id === id);
    if (!m) throw new Error(`Could not resolve to a node with the global id of '${id}'`);
    return m.number;
  };

  function graphql(user, body, send) {
    const { query, variables = {} } = body;
    const data = {};
    const errors = [];
    const canPush = (r) => r.collaborators.get(user.login) === 'push';
    if (/^\s*query/.test(query)) {
      stats.graphqlReads++;
      const r = repos.get(`${variables.owner}/${variables.name}`.toLowerCase());
      if (!r || !r.collaborators.has(user.login)) return send(200, { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] });
      const out = {};
      for (const [, alias, n] of query.matchAll(/(\w+): issue\(number: (\d+)\)/g)) {
        const i = r.issues.get(Number(n));
        out[alias] = i ? { id: `I_${i.id}` } : null;
      }
      return send(200, { data: { repository: out } });
    }
    stats.graphqlWrites++;
    for (const [, alias, field, v] of query.matchAll(/(\w+): (\w+)\(input: \$(\w+)\)/g)) {
      const input = variables[v] ?? {};
      try {
        data[alias] = mutate(field, input);
      } catch (e) {
        data[alias] = null;
        errors.push({ type: e.type ?? 'UNPROCESSABLE', message: e.message, path: [alias] });
      }
    }
    return send(200, errors.length ? { data, errors } : { data });

    function issueOf(id) {
      const hit = findIssue(id);
      if (!hit) throw Object.assign(new Error(`Could not resolve to a node with the global id of '${id}'`), { type: 'NOT_FOUND' });
      if (!canPush(hit.r)) throw Object.assign(new Error('Must have push access to repository'), { type: 'FORBIDDEN' });
      return hit;
    }
    function mutate(field, input) {
      switch (field) {
        case 'createIssue': {
          const r = [...repos.values()].find((x) => `R_${x.id}` === input.repositoryId);
          if (!r) throw new Error(`Could not resolve to a node with the global id of '${input.repositoryId}'`);
          if (!canPush(r)) throw Object.assign(new Error('Must have push access to repository'), { type: 'FORBIDDEN' });
          const t = stamp();
          const i = { id: ids++, number: r.nextNumber++, title: input.title, body: input.body ?? null, state: 'open', state_reason: null, labels: labelNamesFor(r, input.labelIds), milestone: milestoneFor(r, input.milestoneId), author: user.login, created_at: t, updated_at: t };
          r.issues.set(i.number, i);
          return { issue: gqlIssue(r, i) };
        }
        case 'updateIssue': {
          const { r, i } = issueOf(input.id);
          if ('title' in input) i.title = input.title;
          if ('body' in input) i.body = input.body;
          if ('labelIds' in input) i.labels = labelNamesFor(r, input.labelIds);
          if ('milestoneId' in input) i.milestone = milestoneFor(r, input.milestoneId);
          i.updated_at = stamp();
          return { issue: gqlIssue(r, i) };
        }
        case 'closeIssue': {
          const { r, i } = issueOf(input.issueId);
          i.state = 'closed';
          i.state_reason = input.stateReason === 'NOT_PLANNED' ? 'not_planned' : 'completed';
          i.updated_at = stamp();
          return { issue: gqlIssue(r, i) };
        }
        case 'reopenIssue': {
          const { r, i } = issueOf(input.issueId);
          i.state = 'open';
          i.state_reason = 'reopened';
          i.updated_at = stamp();
          return { issue: gqlIssue(r, i) };
        }
        case 'addSubIssue': {
          const { r, i: parent } = issueOf(input.issueId);
          const { i: child } = issueOf(input.subIssueId);
          const old = r.parent.get(child.number);
          if (old && !input.replaceParent) throw new Error('Issue may not contain duplicate sub-issues');
          r.parent.set(child.number, parent.number);
          child.updated_at = parent.updated_at = stamp();
          if (old && r.issues.get(old)) r.issues.get(old).updated_at = stamp();
          return { issue: gqlIssue(r, parent), subIssue: gqlIssue(r, child) };
        }
        case 'removeSubIssue': {
          const { r, i: parent } = issueOf(input.issueId);
          const { i: child } = issueOf(input.subIssueId);
          if (r.parent.get(child.number) !== parent.number) throw new Error('Sub-issue not found');
          r.parent.delete(child.number);
          child.updated_at = parent.updated_at = stamp();
          return { issue: gqlIssue(r, parent), subIssue: gqlIssue(r, child) };
        }
        case 'createCommitOnBranch': {
          const r = repos.get(String(input.branch?.repositoryNameWithOwner).toLowerCase());
          if (!r) throw new Error('Could not resolve to a Repository');
          if (!canPush(r)) throw Object.assign(new Error('Must have push access to repository'), { type: 'FORBIDDEN' });
          if (!r.head) throw new Error(`Branch ${input.branch.branchName} does not exist`);
          if (input.expectedHeadOid !== r.head) stats.staleCommits++;
          if (input.expectedHeadOid !== r.head)
            throw Object.assign(new Error(`Expected branch to point to "${input.expectedHeadOid}" but it did not. Pull and try again.`), { type: 'STALE_DATA' });
          for (const a of input.fileChanges?.additions ?? []) {
            r.files.set(a.path, file(Buffer.from(a.contents, 'base64')));
          }
          for (const d of input.fileChanges?.deletions ?? []) {
            if (!r.files.has(d.path)) throw new Error(`A path was requested for deletion which does not exist as of commit oid \`${r.head}\``);
            r.files.delete(d.path);
          }
          return { commit: { oid: commit(r) } };
        }
        default:
          throw new Error(`Field '${field}' doesn't exist on type 'Mutation' (fake)`);
      }
    }
  }

  const server = http.createServer((req, res) =>
    handle(req, res).catch((e) => {
      res.writeHead(500, { 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ message: String(e) }));
    }),
  );
  /** Test setup: put a file in a repo as one commit. */
  const seedFile = (r, path, text) => {
    r.files.set(path, file(Buffer.from(text)));
    commit(r);
  };
  return { server, repos, makeRepo, seedFile, users, log, stamp, faults, stats };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const port = Number(process.argv[2] ?? 4555);
  const gh = createFakeGitHub();
  gh.server.listen(port, () => console.log(`fake GitHub on http://localhost:${port}`));
}
