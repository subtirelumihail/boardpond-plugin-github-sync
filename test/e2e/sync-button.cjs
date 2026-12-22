// The sidebar Sync button: hidden until a project is linked, enabled only with something to sync,
// nothing is sent on its own, incoming changes are shown but only applied on Sync.
//   npm run build && node test/e2e/sync-button.cjs      (needs Boardpond's dev server, see two-people.cjs)
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const exe = process.env.CHROME || undefined;
const APP = process.env.APP || 'http://localhost:1420/';
const PLUGIN = path.resolve(__dirname, '../..');
const SHOTS = process.env.SHOTS || require('os').tmpdir();
const PORT = 4557;

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? '  ✓' : '  ✗'} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { createFakeGitHub } = await import(path.join(PLUGIN, 'test/fake-github.mjs'));
  const gh = createFakeGitHub();
  await new Promise((r) => gh.server.listen(PORT, r));
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'boardpond-plugin.json'), 'utf8'));
  const code = fs.readFileSync(path.join(PLUGIN, manifest.main), 'utf8');
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const page = await browser.newPage({ viewport: { width: 1300, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((api) => {
    if (sessionStorage.getItem('i')) return;
    sessionStorage.setItem('i', '1');
    localStorage.setItem('boardpond:plugin-data:github-sync', JSON.stringify({ apiBase: api }));
  }, `http://localhost:${PORT}`);
  try {
    await page.goto(APP);
    await page.waitForFunction(() => window.__pbPlugins && window.__pbPlugins.usePlugins.getState().loaded);
    await page.evaluate(([m, c]) => window.__pbPlugins.putPlugin({ manifest: m, code: c, source: { kind: 'upload' } }), [manifest, code]);
    await page.waitForFunction(() => window.__pbPlugins.usePlugins.getState().status['github-sync']?.state === 'active');
    const btn = page.locator('.sidebar-bottom .sync-btn');
    const state = async () => ({
      n: await btn.count(),
      enabled: (await btn.count()) ? await btn.isEnabled() : false,
      text: (await btn.count()) ? (await btn.innerText()).replace(/\s+/g, ' ').trim() : '',
    });
    const writes = () => gh.log.filter((l) => !l.startsWith('GET')).length;

    console.log('1. Before linking');
    await sleep(1200);
    ok((await state()).n === 0, 'no Sync button while nothing is linked');

    console.log('2. Link a project');
    await page.locator('.nav-main', { hasText: /^Plugins$/ }).click();
    await page.locator('.plugin-row', { hasText: 'GitHub Sync' }).locator('.plugin-desc').click();
    await page.fill('.ghs input[type=password]', 'alice-token');
    await page.click('.ghs button:has-text("Connect")');
    await page.waitForSelector('.ghs-account');
    await page.locator('.ghs-prow', { hasText: 'Website' }).locator('button', { hasText: 'Connect to GitHub' }).click();
    await page.click('.ghs button:has-text("Create private repo")');
    await page.waitForSelector('.ghs-status.ok', { timeout: 20000 });
    await sleep(500);
    let s = await state();
    ok(s.n === 1, 'Sync button appears above Settings');
    ok(!s.enabled && /Synced just now/.test(s.text), `disabled, "${s.text}"`);
    const repo = gh.repos.get('alice/boardpond-web');

    console.log('2b. Only on projects connected to a repo');
    const ids = await page.evaluate(() => {
      const st = window.__pb.getState();
      const web = st.data.settings.activeProjectId;
      const other = st.createProject({ name: 'Unlinked', key: 'UNL' });
      return { web, other: other.id };
    });
    await page.evaluate((id) => window.__pb.getState().setActiveProject(id), ids.web); // createProject opened the new one
    await sleep(500);
    const badge = () => page.locator('.project-switch .project-badge').count();
    ok((await badge()) === 1, 'GitHub icon next to the connected project name');
    ok(/Synced with GitHub · alice\/boardpond-web/.test((await page.locator('.project-switch .project-badge').getAttribute('title')) ?? ''), 'its tooltip names the repo');
    await page.locator('.project-switch').click();
    await page.waitForSelector('.project-row');
    ok((await page.locator('.project-row', { hasText: 'Website' }).locator('.project-badge').count()) === 1, 'icon in the project list for Website');
    ok((await page.locator('.project-row', { hasText: 'Unlinked' }).locator('.project-badge').count()) === 0, 'no icon for the unlinked project');
    await page.locator('.popover, .menu').first().screenshot({ path: path.join(SHOTS, 'project-badges-list.png') }).catch(() => {});
    await page.locator('.sidebar-top').screenshot({ path: path.join(SHOTS, 'project-badges-top.png') });
    await page.keyboard.press('Escape');
    await page.evaluate((id) => window.__pb.getState().setActiveProject(id), ids.other);
    await sleep(800);
    ok((await state()).n === 0, 'hidden on a project that is not connected');
    ok((await badge()) === 0, 'no icon on the unlinked project');
    await page.evaluate((id) => window.__pb.getState().setActiveProject(id), ids.web);
    await sleep(800);
    ok((await state()).n === 1, 'back on the connected project');

    console.log('3. Local edit: nothing is sent on its own');
    const w0 = writes();
    await page.evaluate(() => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.key === 'WEB');
      const story = st.data.stories.find((x) => x.projectId === p.id);
      st.updateStory(story.id, { title: 'Renamed locally' });
    });
    await sleep(6000); // longer than the old 4 s auto-sync delay
    ok(writes() === w0, 'no write to GitHub after the edit');
    s = await state();
    ok(s.enabled && /↑?1/.test(s.text), `button enabled with 1 to send ("${s.text}")`);
    await page.screenshot({ path: path.join(SHOTS, 'sync-button-pending.png') });
    await page.locator('.sidebar-bottom').screenshot({ path: path.join(SHOTS, 'sync-button-pending-crop.png') });

    console.log('4. Press Sync');
    await btn.click();
    await page.waitForFunction(() => !document.querySelector('.sync-btn .spin'), null, { timeout: 20000 });
    await sleep(500);
    ok([...repo.issues.values()].some((i) => i.title === 'Renamed locally'), 'the edit reached GitHub');
    s = await state();
    ok(!s.enabled && /Synced just now/.test(s.text), `back to disabled, "${s.text}"`);

    console.log('5. A teammate changes something on GitHub');
    const issue = [...repo.issues.values()][0];
    issue.title = 'Changed by a teammate';
    issue.updated_at = gh.stamp();
    const w1 = writes();
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); // the check also runs every minute
    await sleep(1500);
    s = await state();
    ok(s.enabled && /1/.test(s.text), `button enabled with 1 incoming ("${s.text}")`);
    const localTitle = await page.evaluate((n) => {
      const d = window.__pb.getState().data;
      const p = d.projects.find((x) => x.key === 'WEB');
      return d.stories.find((x) => x.projectId === p.id && x.number === n)?.title;
    }, issue.number);
    ok(localTitle !== 'Changed by a teammate', 'not applied before pressing Sync');
    ok(writes() === w1, 'the check only reads');
    await page.locator('.sidebar-bottom').screenshot({ path: path.join(SHOTS, 'sync-button-incoming-crop.png') });
    await btn.click();
    await page.waitForFunction(() => !document.querySelector('.sync-btn .spin'), null, { timeout: 20000 });
    await sleep(500);
    const after = await page.evaluate((n) => {
      const d = window.__pb.getState().data;
      const p = d.projects.find((x) => x.key === 'WEB');
      return d.stories.find((x) => x.projectId === p.id && x.number === n)?.title;
    }, issue.number);
    ok(after === 'Changed by a teammate', 'applied after pressing Sync');
    s = await state();
    ok(!s.enabled, `disabled again ("${s.text}")`);

    console.log('6. Notes, deletes, epics count too');
    await page.evaluate(() => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.key === 'WEB');
      st.createNote(p.id, { title: 'Fresh note', content: [{ type: 'paragraph', content: 'hello' }], excerpt: 'hello' });
      const victim = st.data.stories.filter((x) => x.projectId === p.id).pop();
      window.__pb.getState().deleteStory(victim.id);
    });
    await sleep(800);
    s = await state();
    ok(s.enabled && /[23]/.test(s.text), `note + delete (+ board layout) to send ("${s.text}")`);
    await btn.click();
    await page.waitForFunction(() => !document.querySelector('.sync-btn .spin'), null, { timeout: 20000 });
    await sleep(500);
    ok([...repo.files.keys()].some((k) => k.includes('fresh-note')), 'note file written');
    ok(!(await state()).enabled, 'nothing left to sync');
    console.log('6b. An epic with no due date (GitHub rejects due_on: null)');
    await page.evaluate(() => {
      const st = window.__pb.getState();
      st.createEpic(st.data.projects.find((x) => x.key === 'WEB').id, { name: 'No date epic' });
    });
    await sleep(800);
    ok((await state()).enabled, 'epic waiting to sync');
    await btn.click();
    await page.waitForFunction(() => !document.querySelector('.sync-btn .spin'), null, { timeout: 20000 });
    await sleep(500);
    ok([...repo.milestones.values()].some((m) => m.title === 'No date epic' && !m.due_on), 'milestone created without a due date');
    ok(!(await state()).enabled, 'not stuck: nothing left to sync');

    console.log('7. One sync = one request + one commit');
    const counts = () => ({ ...gh.stats, commits: repo.commits });
    const runSync = async () => {
      await sleep(600);
      await btn.click();
      await page.waitForFunction(() => !document.querySelector('.sync-btn .spin'), null, { timeout: 20000 });
      await sleep(400);
    };
    let c0 = counts();
    const logMark = gh.log.length;
    await page.evaluate(() => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.key === 'WEB');
      const list = st.data.stories.filter((x) => x.projectId === p.id && !x.archivedAt);
      st.updateStory(list[0].id, { title: 'Batch edit A', priority: 'high' });
      st.updateStory(list[1].id, { description: { blocks: [], text: 'New body B' } });
      st.moveStory(list[2].id, p.columns.find((c) => c.kind === 'done').id, 0);
      st.archiveStories([list[3].id]);
      const note = st.data.notes.find((n) => n.projectId === p.id);
      st.updateNote(note.id, { title: 'Renamed note' });
    });
    await runSync();
    let c1 = counts();
    ok(c1.graphqlWrites - c0.graphqlWrites === 1, `4 story changes + 1 note → ${c1.graphqlWrites - c0.graphqlWrites} GraphQL write request(s)`);
    ok(c1.commits - c0.commits === 1, `→ ${c1.commits - c0.commits} commit(s)`);
    ok(c1.restWrites - c0.restWrites === 0, `→ ${c1.restWrites - c0.restWrites} REST write(s) ${gh.log.slice(logMark).filter((l) => !l.startsWith('GET') && !l.includes('graphql')).join(', ')}`);
    ok([...repo.issues.values()].some((i) => i.title === 'Batch edit A' && i.labels.includes('priority: high')), 'edits are on GitHub');
    ok([...repo.issues.values()].filter((i) => i.state === 'closed').length >= 2, 'moved to Done / archived → closed');
    ok(!(await state()).enabled, 'nothing left to sync');
    c0 = counts();
    await page.evaluate(() => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.key === 'WEB');
      const parent = st.data.stories.find((x) => x.projectId === p.id && !x.parentId && !x.archivedAt);
      st.createStory(p.id, { title: 'Brand new done story', columnId: p.columns.find((c) => c.kind === 'done').id });
      st.createStory(p.id, { title: 'Brand new sub task', parentId: parent.id });
      st.updateStory(parent.id, { title: 'Parent edited too' });
    });
    await runSync();
    c1 = counts();
    ok(c1.graphqlWrites - c0.graphqlWrites === 2, `new stories → ${c1.graphqlWrites - c0.graphqlWrites} GraphQL write requests (create, then close/link/commit)`);
    ok(c1.commits - c0.commits === 1, `→ ${c1.commits - c0.commits} commit`);
    const nd = [...repo.issues.values()].find((i) => i.title === 'Brand new done story');
    const ns = [...repo.issues.values()].find((i) => i.title === 'Brand new sub task');
    const par = [...repo.issues.values()].find((i) => i.title === 'Parent edited too');
    ok(nd && nd.state === 'closed', 'new Done story is closed');
    ok(ns && par && repo.parent.get(ns.number) === par.number, 'new sub task is a sub-issue of its parent');
    ok(JSON.parse(repo.files.get('.boardpond/board.json').text).order[nd.number] !== undefined, 'board.json has the new numbers');
    ok(!(await state()).enabled, 'nothing left to sync');
    c0 = counts();
    await runSync().catch(() => {});
    ok(counts().graphqlWrites === c0.graphqlWrites && counts().commits === c0.commits, 'up to date: no writes at all');

    console.log('8. A repo set up before the rename keeps its .projectboard folder');
    const old = gh.makeRepo('alice', 'old-board');
    gh.seedFile(old, '.projectboard/board.json', JSON.stringify({ format: 'projectboard-board', version: 1, project: { name: 'Legacy', key: 'LEG', color: '#30a46c' }, columns: [{ id: 'c-todo', name: 'To Do', kind: 'todo' }, { id: 'c-done', name: 'Done', kind: 'done' }], order: {}, due: {}, epics: {}, labels: {} }));
    await page.locator('.nav-main', { hasText: /^Plugins$/ }).click();
    await page.locator('.plugin-row', { hasText: 'GitHub Sync' }).locator('.plugin-desc').click();
    await page.click('.ghs button:has-text("Open a project from GitHub")');
    await page.locator('.ghs-repo', { hasText: 'alice/old-board' }).click();
    await page.waitForFunction(() => window.__pb.getState().data.projects.some((x) => x.name === 'Legacy'), null, { timeout: 20000 });
    await sleep(1500);
    const legacyId = await page.evaluate(() => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.name === 'Legacy');
      st.setActiveProject(p.id);
      st.createStory(p.id, { title: 'Story in an old repo', columnId: p.columns[0].id });
      st.createNote(p.id);
      return p.id;
    });
    ok(!!legacyId, 'opened the old repo as project “Legacy”');
    await runSync();
    await runSync().catch(() => {});
    const paths = [...old.files.keys()];
    ok(paths.some((k) => k.startsWith('.projectboard/notes/')), 'notes go to .projectboard/notes/');
    ok(!paths.some((k) => k.startsWith('.boardpond/')), `nothing written to .boardpond/ (${paths.join(', ')})`);
    ok(JSON.parse(old.files.get('.projectboard/board.json').text).format === 'projectboard-board', 'board.json keeps its format');
    ok([...old.issues.values()].some((i) => i.title === 'Story in an old repo'), 'the story became an issue');

    ok(!errors.length, `no page errors ${errors.join(' | ')}`);
  } catch (e) {
    fails++;
    console.log('  ✗ CRASH', e.stack || e);
  } finally {
    console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
    await browser.close();
    gh.server.close();
    process.exit(fails ? 1 : 0);
  }
})();
