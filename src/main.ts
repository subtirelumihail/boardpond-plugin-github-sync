/**
 * GitHub Sync for Boardpond: share projects through a GitHub repository.
 *
 *  - Stories are GitHub issues (the story number is the issue number), epics are milestones,
 *    sub tasks are sub-issues, status/type/priority are labels.
 *  - Notes and the board layout are files in the repo (.boardpond/; .projectboard/ in older repos).
 *  - Several projects can each be connected to their own repo. Anyone with access to the repo can
 *    "Open a project from GitHub" and work on it with you.
 */
import type { PluginContext, Project } from '../types/boardpond';
import { DEFAULT_API, GitHub, GitHubError, NEW_TOKEN_URL, type GhRepo, type GhUser } from './github';
import { LinkSync, newLink, pendingTotal, type Link } from './engine';
import { BOARD_PATH, LEGACY_BOARD_PATH, parseBoard } from './model';

/** How often to look (read-only) for changes on GitHub. */
const CHECK_MS = 60_000;

type Runtime = { state: 'idle' | 'syncing' | 'error'; message?: string };

type Panel =
  | { kind: 'none' }
  | { kind: 'connect'; projectId: string }
  | { kind: 'open' };

export function activate(ctx: PluginContext) {
  const st = ctx.storage;
  const api = () => st.get<string>('apiBase') || DEFAULT_API;
  const timeout = () => st.get<number>('timeoutMs') || 30_000;
  let token = st.get<string>('token') ?? '';
  let user = st.get<GhUser>('user') ?? null;
  let links: Link[] = st.get<Link[]>('links') ?? [];
  const runtime = new Map<string, Runtime>();
  let gh = token ? new GitHub(token, api(), timeout()) : null;
  let panel: Panel = { kind: 'none' };
  let repoCache: GhRepo[] | null = null;
  let orgCache: string[] | null = null;

  const listeners = new Set<() => void>();
  const changed = () => {
    listeners.forEach((fn) => fn());
    refreshButton();
  };
  const saveLinks = () => st.set('links', links);

  /* ------------------------------ syncing (manual) ----------------------------- */
  // Nothing goes to GitHub on its own: the Sync button (sidebar, above Settings) or "Sync now" sends and
  // receives everything. In the background we only count local changes and look (read-only) for new ones.

  let running: Promise<void> | null = null;
  /** Projects asked for while a sync was running ('all' = every link); synced right after it. */
  let queued: Set<string> | 'all' | null = null;
  /** Changes found on GitHub by the background check, per project. */
  const incoming = new Map<string, number>();

  async function syncAll(only?: string) {
    if (!gh || !links.length) return;
    const want: Set<string> | 'all' = only ? new Set([only]) : 'all';
    if (running) {
      queued = queued === 'all' || want === 'all' ? 'all' : new Set([...(queued ?? []), ...want]);
      return running;
    }
    running = (async () => {
      let batch: Set<string> | 'all' | null = want;
      while (batch) {
        queued = null;
        for (const link of [...links]) {
          if (batch !== 'all' && !batch.has(link.projectId)) continue;
          runtime.set(link.projectId, { state: 'syncing' });
          changed();
          try {
            await new LinkSync(ctx, gh!, link, saveLinks, user?.login ?? null).run();
            runtime.set(link.projectId, { state: 'idle' });
            incoming.set(link.projectId, 0);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            link.error = msg;
            runtime.set(link.projectId, { state: 'error', message: msg });
            ctx.log('sync failed', link.repo, e);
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

  /** Look for changes on GitHub without applying them (cached requests: free when nothing changed). */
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
          ctx.log('check failed', link.repo, e); // offline etc.: the button just shows what we know
        }
      }
    } finally {
      checking = false;
      changed();
    }
  }

  /** The open project's link: the Sync button is about that project only. */
  const activeLink = () => {
    const id = ctx.app.store.getState().data.settings.activeProjectId;
    return links.find((l) => l.projectId === id) ?? null;
  };

  const syncButton = ctx.ui.registerSyncButton({
    label: 'GitHub',
    onSync: () => {
      const link = activeLink();
      return link ? syncAll(link.projectId) : undefined;
    },
  });
  ctx.onDispose(() => syncButton.dispose());

  /** A GitHub icon next to the name of every project connected to a repo. */
  let badgeKey = '';
  function refreshBadges() {
    const badges = links.map((l) => ({
      projectId: l.projectId,
      icon: 'github' as const,
      title: `Synced with GitHub · ${l.repo}${l.readOnly ? ' (read-only)' : ''}${l.error ? ' · last sync failed' : ''}`,
    }));
    const key = JSON.stringify(badges);
    if (key === badgeKey) return;
    badgeKey = key;
    ctx.ui.setProjectBadges?.(badges); // older apps don't have badges
  }

  /** Show the Sync button only on projects connected to a repo, with what's waiting for that project. */
  function refreshButton() {
    refreshBadges();
    const link = activeLink();
    if (!gh || !link) return syncButton.update({ hidden: true, outgoing: 0, incoming: 0, lastSync: null });
    const outgoing = pendingTotal(new LinkSync(ctx, gh, link, saveLinks).pending());
    const inc = incoming.get(link.projectId) ?? 0;
    syncButton.update({
      busy: runtime.get(link.projectId)?.state === 'syncing',
      outgoing,
      incoming: inc,
      lastSync: link.lastSync,
      error: link.error,
      details: [`Repository: ${link.repo}${link.readOnly ? ' (read-only: your changes stay here)' : ''}`],
    });
  }

  // Count local changes as they happen (no network).
  let recount: ReturnType<typeof setTimeout> | null = null;
  const unsub = ctx.app.store.subscribe((s, prev) => {
    if (!links.length || s.data === prev.data || running) return;
    if (recount) clearTimeout(recount);
    recount = setTimeout(() => {
      recount = null;
      changed(); // the button and this plugin's page
    }, 300);
  });
  ctx.onDispose(unsub);
  ctx.onDispose(() => recount && clearTimeout(recount));

  // Look for teammates' changes now and then, and when the window comes back to the front.
  const poll = setInterval(() => void checkRemote(), links.length > 3 ? CHECK_MS * 2 : CHECK_MS);
  ctx.onDispose(() => clearInterval(poll));
  const onFocus = () => void checkRemote();
  window.addEventListener('focus', onFocus);
  ctx.onDispose(() => window.removeEventListener('focus', onFocus));
  const first = setTimeout(() => {
    refreshButton();
    void checkRemote();
  }, 1000);
  ctx.onDispose(() => clearTimeout(first));

  /* ---------------------------------- account -------------------------------- */

  async function connectToken(raw: string) {
    const t = raw.trim();
    if (!t) throw new Error('Paste the token first.');
    const client = new GitHub(t, api(), timeout());
    const u = await client.user();
    token = t;
    user = u;
    gh = client;
    await st.set('token', t);
    await st.set('user', u);
    repoCache = null;
    changed();
    void syncAll();
  }

  async function signOut() {
    const ok = await ctx.ui.confirm({
      title: 'Disconnect GitHub?',
      message: 'Syncing stops for every project. Your boards and the GitHub repos are kept; connect again any time.',
      confirmLabel: 'Disconnect',
    });
    if (!ok) return;
    token = '';
    user = null;
    gh = null;
    await st.delete('token');
    await st.delete('user');
    changed();
  }

  /* ---------------------------------- linking -------------------------------- */

  const data = () => ctx.app.store.getState().data;
  const linkOf = (projectId: string) => links.find((l) => l.projectId === projectId);

  async function repos() {
    repoCache ??= (await gh!.repos()).filter((r) => r.has_issues !== false);
    return repoCache;
  }
  async function orgs() {
    orgCache ??= (await gh!.orgs()).map((o) => o.login);
    return orgCache;
  }

  /** The repo's board.json: `.boardpond/`, or `.projectboard/` in repos set up before the rename. */
  async function readBoardFile(repo: string) {
    return (await gh!.readFile(repo, BOARD_PATH)) ?? (await gh!.readFile(repo, LEGACY_BOARD_PATH));
  }

  async function connectProject(projectId: string, repo: GhRepo, importMode: Link['importMode']) {
    const project = data().projects.find((p) => p.id === projectId)!;
    const taken = links.find((l) => l.repo.toLowerCase() === repo.full_name.toLowerCase());
    if (taken) throw new Error(`${repo.full_name} is already connected to another project here.`);
    const board = await readBoardFile(repo.full_name);
    const existing = board ? parseBoard(board.text) : null;
    if (existing) {
      const open = await ctx.ui.confirm({
        title: `${repo.full_name} already has a board`,
        message: `It holds the project “${existing.project.name}” (${existing.project.key}). Open it as its own project instead of mixing it into “${project.name}”?`,
        confirmLabel: 'Open it instead',
      });
      if (open) return openProject(repo);
      return;
    }
    const link = newLink(projectId, repo.full_name, repo.html_url, importMode);
    link.readOnly = repo.permissions ? !repo.permissions.push : false;
    links = [...links, link];
    await saveLinks();
    panel = { kind: 'none' };
    changed();
    ctx.ui.toast(`Connecting ${project.name} to ${repo.full_name}…`);
    await syncAll(projectId);
    if (!link.error) ctx.ui.toast(`${project.name} is synced with GitHub`);
  }

  async function createRepoAndConnect(projectId: string, owner: string | null, name: string) {
    const project = data().projects.find((p) => p.id === projectId)!;
    const repo = await gh!.createRepo(owner, name, `Boardpond: ${project.name}`);
    repoCache = null;
    await connectProject(projectId, repo, 'none');
  }

  /** A teammate's side: make a local project from a repo and keep it in sync. */
  async function openProject(repo: GhRepo) {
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
        confirmLabel: 'Create project',
      });
      if (!ok) return;
    }
    const s = ctx.app.store.getState();
    const project: Project = s.createProject({
      name: board?.project.name ?? repo.name,
      key: board?.project.key,
      color: board?.project.color,
      withDefaultLabels: false,
    });
    if (board) {
      // Same column ids as everyone else, so the board layout lines up.
      ctx.app.store.setState((x) => ({
        data: { ...x.data, projects: x.data.projects.map((p) => (p.id === project.id ? { ...p, columns: board.columns.map((c) => ({ ...c })) } : p)) },
      }));
    }
    const link = newLink(project.id, repo.full_name, repo.html_url, board ? 'all' : 'open');
    link.readOnly = repo.permissions ? !repo.permissions.push : false;
    if (board && board.project.key !== project.key) {
      link.sharedKey = board.project.key;
      link.notices.push(`You already have a project with the key ${board.project.key}, so this one is ${project.key} here (still ${board.project.key} for everyone else).`);
    }
    links = [...links, link];
    await saveLinks();
    panel = { kind: 'none' };
    ctx.app.store.getState().setActiveProject(project.id);
    changed();
    ctx.ui.toast(`Opening ${repo.full_name}…`);
    await syncAll(project.id);
    if (!link.error) ctx.ui.toast(`${project.name} is ready${link.readOnly ? ' (read-only: you can view but not push changes)' : ''}`);
  }

  async function disconnect(projectId: string) {
    const link = linkOf(projectId);
    if (!link) return;
    const ok = await ctx.ui.confirm({
      title: `Stop syncing with ${link.repo}?`,
      message: 'The project stays here and the issues stay on GitHub; they just stop updating each other. You can connect again later (issues are matched back by number).',
      confirmLabel: 'Stop syncing',
    });
    if (!ok) return;
    links = links.filter((l) => l !== link);
    runtime.delete(projectId);
    await saveLinks();
    changed();
  }

  /* ----------------------------------- menu ---------------------------------- */

  ctx.ui.registerStoryMenuItem({
    id: 'open-on-github',
    label: 'Open issue on GitHub',
    run(ids) {
      const story = data().stories.find((s) => s.id === ids[0]);
      const link = story && linkOf(story.projectId);
      const n = story && link?.storyIssue[story.id];
      if (!link || !n) {
        ctx.ui.toast(link ? 'This story is not on GitHub yet: press Sync (sidebar, above Settings) first.' : "This story's project isn't connected to GitHub.", 'error');
        return;
      }
      void ctx.host.openExternal(link.issues[n]?.url ?? `${link.repoUrl}/issues/${n}`);
    },
  });

  /* ------------------------------------ UI ----------------------------------- */

  ctx.ui.registerView({
    id: 'main',
    title: 'GitHub Sync',
    icon: '🐙',
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 30_000);
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    },
  });

  function view() {
    const root = h('div', { class: 'ghs' }, style());
    root.append(
      h('h1', {}, '🐙 GitHub Sync'),
      h(
        'p',
        { class: 'ghs-muted' },
        'Share projects through a GitHub repo. Stories become issues (same numbers), epics milestones, sub tasks sub-issues; notes and the board layout are saved as files. Everyone with access to the repo can open the project and work on it with you. Nothing is sent or received until you press Sync (in the sidebar, above Settings).',
      ),
    );
    if (!gh || !user) {
      root.append(connectCard());
      return root;
    }
    root.append(accountCard(), projectsCard());
    if (panel.kind === 'connect') root.append(connectProjectPanel(panel.projectId));
    if (panel.kind === 'open') root.append(openPanel());
    return root;
  }

  function connectCard() {
    const input = h('input', { class: 'ghs-input grow', placeholder: 'Paste your token (ghp_… or github_pat_…)', type: 'password', autocomplete: 'off' }) as HTMLInputElement;
    const err = h('div', { class: 'ghs-error' });
    const go = button('Connect', 'btn primary', async () => {
      err.textContent = '';
      go.disabled = true;
      try {
        await connectToken(input.value);
      } catch (e) {
        err.textContent = e instanceof Error ? e.message : String(e);
      } finally {
        go.disabled = false;
      }
    });
    input.onkeydown = (e) => e.key === 'Enter' && go.click();
    return card(
      h('div', { class: 'ghs-title' }, 'Connect your GitHub account'),
      h(
        'ol',
        { class: 'ghs-steps' },
        h(
          'li',
          {},
          button('Create a token on GitHub ↗', 'btn sm', () => ctx.host.openExternal(NEW_TOKEN_URL)),
          h('span', { class: 'ghs-muted inline' }, ' Everything is filled in: scroll down and click '),
          h('b', {}, 'Generate token'),
          h('span', { class: 'ghs-muted inline' }, ', then copy it.'),
        ),
        h('li', {}, h('div', { class: 'ghs-row' }, input, go)),
      ),
      err,
      h('p', { class: 'ghs-fine' }, 'The token stays on this computer and is only sent to GitHub. It needs the "repo" scope to read and write issues and files in your private repos. You can revoke it any time in GitHub → Settings → Developer settings.'),
    );
  }

  function accountCard() {
    return card(
      h(
        'div',
        { class: 'ghs-account' },
        h('img', { src: user!.avatar_url, alt: '' }),
        h('div', {}, h('div', { class: 'ghs-title' }, user!.name || user!.login), h('div', { class: 'ghs-muted' }, `@${user!.login} · connected`)),
        button('Disconnect', 'btn sm ghost', signOut),
      ),
    );
  }

  function projectsCard() {
    const projects = [...data().projects].sort((a, b) => a.order - b.order);
    const rows = projects.map((p) => {
      const link = linkOf(p.id);
      const rt = runtime.get(p.id);
      const swatch = h('span', { class: 'ghs-swatch', style: `background:${p.color}` }, p.name.charAt(0).toUpperCase());
      const name = h('div', { class: 'ghs-pname' }, p.name, h('span', { class: 'ghs-key' }, p.key));
      if (!link) {
        return h(
          'div',
          { class: 'ghs-prow' },
          swatch,
          h('div', { class: 'grow' }, name, h('div', { class: 'ghs-muted small' }, 'Only on this computer')),
          button('Connect to GitHub', 'btn sm', () => {
            panel = { kind: 'connect', projectId: p.id };
            changed();
          }),
        );
      }
      const status =
        rt?.state === 'syncing'
          ? h('span', { class: 'ghs-status' }, '⟳ Syncing…')
          : link.error
            ? h('span', { class: 'ghs-status error' }, `⚠ ${link.error}`)
            : link.lastSync
              ? h('span', { class: 'ghs-status ok' }, `✓ Synced ${ago(link.lastSync)}`)
              : h('span', { class: 'ghs-status' }, 'Waiting for the first sync…');
      const pend = gh ? pendingTotal(new LinkSync(ctx, gh, link, saveLinks).pending()) : 0;
      const inc = incoming.get(p.id) ?? 0;
      const waiting =
        rt?.state !== 'syncing' && (pend || inc)
          ? h('div', { class: 'ghs-waiting' }, [pend && `${pend} change${pend === 1 ? '' : 's'} to send`, inc && `${inc} new on GitHub`].filter(Boolean).join(' · '))
          : '';
      const repoA = h('a', { href: link.repoUrl, target: '_blank', rel: 'noreferrer' }, link.repo);
      repoA.onclick = (e) => {
        e.preventDefault();
        void ctx.host.openExternal(link.repoUrl);
      };
      const notices = link.notices.length
        ? h('details', { class: 'ghs-notices' }, h('summary', {}, `Recent activity (${link.notices.length})`), h('ul', {}, ...link.notices.slice(0, 8).map((n) => h('li', {}, n))))
        : '';
      return h(
        'div',
        { class: 'ghs-prow linked' },
        swatch,
        h(
          'div',
          { class: 'grow' },
          name,
          h('div', { class: 'ghs-muted small' }, '⇄ ', repoA, link.readOnly ? h('span', { class: 'ghs-badge' }, 'read-only') : ''),
          status,
          waiting,
          notices,
        ),
        h(
          'div',
          { class: 'ghs-actions' },
          button('Sync now', pend || inc || link.error ? 'btn sm primary' : 'btn sm', () => syncAll(p.id)),
          button('Stop syncing', 'btn sm ghost', () => disconnect(p.id)),
        ),
      );
    });
    return card(
      h(
        'div',
        { class: 'ghs-row between' },
        h('div', { class: 'ghs-title' }, 'Projects'),
        button('Open a project from GitHub…', 'btn sm primary', () => {
          panel = { kind: 'open' };
          changed();
        }),
      ),
      ...rows,
      rows.length ? '' : h('div', { class: 'ghs-muted' }, 'No projects yet.'),
    );
  }

  /** Repo list with search; calls `onPick`. */
  function repoPicker(onPick: (r: GhRepo) => void, filter?: (r: GhRepo) => boolean) {
    const wrap = h('div', { class: 'ghs-picker' });
    const search = h('input', { class: 'ghs-input', placeholder: 'Search your repositories…' }) as HTMLInputElement;
    const list = h('div', { class: 'ghs-repos' }, h('div', { class: 'ghs-muted' }, 'Loading repositories…'));
    wrap.append(search, list);
    let all: GhRepo[] = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((r) => (!filter || filter(r)) && (!q || r.full_name.toLowerCase().includes(q))).slice(0, 60);
      list.replaceChildren(
        ...shown.map((r) => {
          const row = h(
            'button',
            { class: 'ghs-repo', type: 'button' },
            h('span', { class: 'ghs-repo-name' }, r.full_name),
            h('span', { class: 'ghs-badge' }, r.private ? 'private' : 'public'),
            r.permissions && !r.permissions.push ? h('span', { class: 'ghs-badge' }, 'read-only') : '',
          );
          row.onclick = () => onPick(r);
          return row;
        }),
      );
      if (!shown.length) list.append(h('div', { class: 'ghs-muted' }, q ? 'No matching repository.' : 'No repositories.'));
    };
    search.oninput = draw;
    repos()
      .then((r) => {
        all = r;
        draw();
        search.focus();
      })
      .catch((e) => list.replaceChildren(h('div', { class: 'ghs-error' }, (e as Error).message)));
    return wrap;
  }

  function connectProjectPanel(projectId: string) {
    const project = data().projects.find((p) => p.id === projectId);
    if (!project) return '';
    const storyCount = data().stories.filter((s) => s.projectId === projectId).length;
    const err = h('div', { class: 'ghs-error' });
    const fail = (e: unknown) => (err.textContent = e instanceof Error ? e.message : String(e));
    const close = button('Cancel', 'btn sm ghost', () => {
      panel = { kind: 'none' };
      changed();
    });

    // New repo
    const owner = h('select', { class: 'ghs-input' }, h('option', { value: '' }, user!.login)) as HTMLSelectElement;
    orgs()
      .then((os) => os.forEach((o) => owner.append(h('option', { value: o }, o))))
      .catch(() => {});
    const name = h('input', { class: 'ghs-input grow', value: `boardpond-${project.key.toLowerCase()}` }) as HTMLInputElement;
    const create = button('Create private repo & connect', 'btn primary sm', async () => {
      err.textContent = '';
      create.disabled = true;
      try {
        await createRepoAndConnect(projectId, owner.value || null, name.value.trim());
      } catch (e) {
        fail(e);
      } finally {
        create.disabled = false;
      }
    });

    // Existing repo
    const mode = h(
      'select',
      { class: 'ghs-input' },
      h('option', { value: 'open' }, 'Bring in its open issues'),
      h('option', { value: 'all' }, 'Bring in all issues (open and closed)'),
      h('option', { value: 'none' }, 'Only issues created from now on'),
    ) as HTMLSelectElement;
    const picker = repoPicker(async (r) => {
      err.textContent = '';
      if (r.permissions && !r.permissions.push) {
        const ok = await ctx.ui.confirm({ title: 'Read-only repository', message: `You can't push to ${r.full_name}, so changes made here won't reach GitHub. Connect anyway?`, confirmLabel: 'Connect' });
        if (!ok) return;
      }
      try {
        await connectProject(projectId, r, mode.value as Link['importMode']);
      } catch (e) {
        fail(e);
      }
    });

    return card(
      h('div', { class: 'ghs-row between' }, h('div', { class: 'ghs-title' }, `Connect “${project.name}” to GitHub`), close),
      storyCount
        ? h('p', { class: 'ghs-note' }, `Its ${storyCount} ${storyCount === 1 ? 'story becomes an issue' : 'stories become issues'}. Story IDs switch to the issue numbers (e.g. ${project.key}-12 → ${project.key}-#), so they can never clash with a teammate's.`)
        : '',
      h('div', { class: 'ghs-sub' }, 'A new private repository (recommended)'),
      h('div', { class: 'ghs-row' }, owner, h('span', { class: 'ghs-muted' }, '/'), name, create),
      h('div', { class: 'ghs-sub' }, 'Or a repository you already have'),
      h('div', { class: 'ghs-row' }, h('span', { class: 'ghs-muted small' }, 'Existing issues:'), mode),
      picker,
      err,
    );
  }

  function openPanel() {
    const err = h('div', { class: 'ghs-error' });
    const close = button('Cancel', 'btn sm ghost', () => {
      panel = { kind: 'none' };
      changed();
    });
    const picker = repoPicker(
      async (r) => {
        err.textContent = '';
        try {
          await openProject(r);
        } catch (e) {
          err.textContent = e instanceof Error ? e.message : String(e);
        }
      },
      (r) => !links.some((l) => l.repo.toLowerCase() === r.full_name.toLowerCase()),
    );
    return card(
      h('div', { class: 'ghs-row between' }, h('div', { class: 'ghs-title' }, 'Open a project from GitHub'), close),
      h('p', { class: 'ghs-muted' }, 'Pick the repository a teammate connected their project to. It opens as a project here; press Sync whenever you want to send your changes and get theirs.'),
      picker,
      err,
    );
  }
}

/* ----------------------------------- DOM ------------------------------------ */

function h(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'value' && 'value' in el) (el as HTMLInputElement).value = v;
    else el.setAttribute(k, v);
  }
  el.append(...children);
  return el;
}

function button(label: string, cls: string, onClick: () => unknown) {
  const b = h('button', { class: cls, type: 'button' }, label) as HTMLButtonElement;
  b.onclick = () => void onClick();
  return b;
}

const card = (...children: (Node | string)[]) => h('div', { class: 'ghs-card' }, ...children);

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}

function style() {
  return h(
    'style',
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
.ghs-notices ul{margin:4px 0 0;padding-left:18px}`,
  );
}
