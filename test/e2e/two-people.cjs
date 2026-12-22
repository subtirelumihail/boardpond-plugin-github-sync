// Two people (Alice, Bob) + a read-only teammate (Carol) syncing one project through the fake GitHub.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
// Usage: start Boardpond's web dev server (pnpm dev in the Boardpond repo), build this plugin, then
//   npm run e2e                     (APP=http://localhost:1420 and CHROME=/path/to/chrome are optional)
const exe = process.env.CHROME || undefined; // default: Playwright's own Chromium (npx playwright-core install chromium)
const APP = process.env.APP || 'http://localhost:1420/';
const PLUGIN = path.resolve(__dirname, '../..');
const SHOTS = process.env.SHOTS || require('os').tmpdir();
const PORT = 4555;
const API = `http://localhost:${PORT}`;

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { createFakeGitHub } = await import(path.join(PLUGIN, 'test/fake-github.mjs'));
  const gh = createFakeGitHub();
  await new Promise((r) => gh.server.listen(PORT, r));
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'boardpond-plugin.json'), 'utf8'));
  const code = fs.readFileSync(path.join(PLUGIN, manifest.main), 'utf8');
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const errors = [];

  async function person(name, preset) {
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(`${name} console: ${m.text()}`));
    await page.addInitScript(
      ([api, preset]) => {
        if (sessionStorage.getItem('init')) return;
        sessionStorage.setItem('init', '1');
        localStorage.setItem('boardpond:plugin-data:github-sync', JSON.stringify({ apiBase: api, ...(preset || {}) }));
      },
      [API, preset],
    );
    await page.goto(APP);
    await page.waitForFunction(() => window.__pbPlugins && window.__pbPlugins.usePlugins.getState().loaded);
    await page.evaluate(([manifest, code]) => window.__pbPlugins.putPlugin({ manifest, code, source: { kind: 'upload' } }), [manifest, code]);
    await page.waitForFunction(() => window.__pbPlugins.usePlugins.getState().status['github-sync']?.state === 'active');
    await page.evaluate(() => window.__pbPlugins.usePlugins.getState()); // noop
    await page.locator('.nav-main', { hasText: /^Plugins$/ }).click();
    await page.locator('.plugin-row', { hasText: 'GitHub Sync' }).locator('.plugin-desc').click();
    await page.waitForSelector('.ghs');
    return page;
  }

  const links = (page) =>
    page.evaluate(
      () =>
        new Promise((resolve) => {
          const req = indexedDB.open('boardpond', 1);
          req.onsuccess = () => {
            const g = req.result.transaction('kv', 'readonly').objectStore('kv').get('boardpond:plugin-data:github-sync');
            g.onsuccess = () => resolve(JSON.parse(g.result || '{}').links || []);
            g.onerror = () => resolve([]);
          };
          req.onerror = () => resolve([]);
        }),
    );
  async function sync(page, label) {
    const before = (await links(page)).map((l) => l.lastSync || 0);
    for (const b of await page.locator('.ghs button', { hasText: 'Sync now' }).all()) await b.click();
    for (let i = 0; i < 100; i++) {
      await sleep(150);
      const now = await links(page);
      const busy = await page.locator('.ghs-status', { hasText: 'Syncing' }).count();
      if (!busy && now.every((l, k) => (l.lastSync || 0) > (before[k] || 0) || l.error)) {
        const errs = now.filter((l) => l.error).map((l) => l.error);
        if (errs.length) console.log(`  ! ${label} sync error: ${errs.join(' | ')}`);
        return;
      }
    }
    throw new Error(`${label}: sync did not finish`);
  }
  // Snapshot of a project as plain data, for comparisons.
  const snap = (page, key) =>
    page.evaluate((key) => {
      const d = window.__pb.getState().data;
      const p = d.projects.find((x) => x.key === key);
      if (!p) return null;
      const col = (id) => p.columns.find((c) => c.id === id)?.name;
      const st = d.stories.filter((s) => s.projectId === p.id);
      const num = (id) => st.find((s) => s.id === id)?.number ?? null;
      return {
        key: p.key,
        name: p.name,
        columns: p.columns.map((c) => `${c.id}:${c.name}:${c.kind}`),
        labels: p.labels.map((l) => l.name).sort(),
        stories: st
          .map((s) => ({
            n: s.number,
            title: s.title,
            col: col(s.columnId),
            archived: !!s.archivedAt,
            type: s.type,
            priority: s.priority,
            labels: p.labels.filter((l) => s.labelIds.includes(l.id)).map((l) => l.name).sort(),
            epic: d.epics.find((e) => e.id === s.epicId)?.name ?? null,
            parent: num(s.parentId),
            // References carry this computer's project key: compare them key-free.
            body: s.description.text.trim().split(`${p.key}-`).join('KEY-'),
            atts: (s.attachments ?? []).map((a) => a.id).sort().join(','),
          }))
          .sort((a, b) => a.n - b.n),
        epics: d.epics.filter((e) => e.projectId === p.id).map((e) => `${e.name}|${e.dueDate}|${e.color}`).sort(),
        notes: d.notes.filter((n) => n.projectId === p.id).map((n) => n.title).sort(),
      };
    }, key);
  const store = (page, fn, arg) => page.evaluate(fn, arg);
  const storyId = (page, key, n) =>
    page.evaluate(([key, n]) => {
      const d = window.__pb.getState().data;
      const p = d.projects.find((x) => x.key === key);
      return d.stories.find((s) => s.projectId === p.id && s.number === n)?.id;
    }, [key, n]);

  try {
    /* ------------------------------------------------------------------ 1 */
    console.log('1. Alice connects GitHub through the UI');
    const alice = await person('alice', { timeoutMs: 3000 });
    await alice.fill('.ghs input[type=password]', 'wrong-token');
    await alice.click('.ghs button:has-text("Connect")');
    await alice.waitForSelector('.ghs-error:not(:empty)');
    ok(/token/i.test(await alice.locator('.ghs-error').innerText()), 'a bad token shows a clear error');
    await alice.fill('.ghs input[type=password]', 'alice-token');
    await alice.click('.ghs button:has-text("Connect")');
    await alice.waitForSelector('.ghs-account');
    ok((await alice.locator('.ghs-account').innerText()).includes('@alice'), 'account shown');

    /* ------------------------------------------------------------------ 2 */
    console.log('2. Alice connects “Website” to a new private repo');
    const before = await snap(alice, 'WEB');
    await alice.locator('.ghs-prow', { hasText: 'Website' }).locator('button', { hasText: 'Connect to GitHub' }).click();
    await alice.click('.ghs button:has-text("Create private repo")');
    await alice.waitForSelector('.ghs-status.ok', { timeout: 20000 });
    const repo = gh.repos.get('alice/boardpond-web');
    ok(!!repo, 'repo alice/boardpond-web created');
    const a1 = await snap(alice, 'WEB');
    ok(repo.issues.size === before.stories.length, `every story became an issue (${repo.issues.size}/${before.stories.length})`);
    ok(a1.stories.every((s) => repo.issues.get(s.n)?.title === s.title), 'story numbers = issue numbers');
    ok(new Set(a1.stories.map((s) => s.n)).size === a1.stories.length, 'numbers unique');
    ok(repo.files.has('.boardpond/board.json'), 'board.json written');
    ok([...repo.files.keys()].filter((k) => k.startsWith('.boardpond/notes/')).length === before.notes.length, 'notes written as files');
    ok(repo.milestones.size === before.epics.length, 'epics → milestones');
    const done = a1.stories.find((s) => s.col === 'Done');
    ok(done && repo.issues.get(done.n).state === 'closed', 'Done story → closed issue');
    ok([...repo.labels.keys()].includes('status: in progress'), 'status labels created');

    /* ------------------------------------------------------------------ 3 */
    console.log('3. Bob opens the project from GitHub');
    repo.collaborators.set('bob', 'push');
    const bob = await person('bob', { token: 'bob-token', user: gh.users['bob-token'] });
    // Bob already has his own "Website" (WEB) from the seed: the opened project must get another key.
    await bob.click('.ghs button:has-text("Open a project from GitHub")');
    await bob.locator('.ghs-repo', { hasText: 'alice/boardpond-web' }).click();
    await bob.waitForSelector('.ghs-status.ok', { timeout: 20000 });
    await sync(bob, 'bob');
    const bobKey = await bob.evaluate(() => {
      const d = window.__pb.getState().data;
      return d.projects.find((p) => p.id === d.settings.activeProjectId).key;
    });
    const b1 = await snap(bob, bobKey);
    ok(b1 && b1.name === 'Website', `Bob has the project (key ${bobKey})`);
    const strip = (s) => ({ ...s, key: undefined });
    ok(JSON.stringify(b1.stories) === JSON.stringify(a1.stories), 'Bob sees exactly the same stories (numbers, columns, labels, epics, parents, text)');
    if (JSON.stringify(b1.stories) !== JSON.stringify(a1.stories)) console.log(JSON.stringify(a1.stories[0]), '\n', JSON.stringify(b1.stories[0]));
    ok(JSON.stringify(b1.columns) === JSON.stringify(a1.columns), 'same columns (same ids)');
    ok(JSON.stringify(b1.labels) === JSON.stringify(a1.labels), 'same labels');
    ok(JSON.stringify(b1.epics) === JSON.stringify(a1.epics), 'same epics (name, deadline, colour)');
    ok(JSON.stringify(b1.notes) === JSON.stringify(a1.notes), 'same notes');
    void strip;

    /* ------------------------------------------------------------------ 4 */
    console.log('4. Both edit the same story at the same time (different fields)');
    const n4 = a1.stories.find((s) => s.col === 'To Do').n;
    await store(alice, ([id]) => window.__pb.getState().updateStory(id, { title: 'Pricing page (Alice renamed)' }), [await storyId(alice, 'WEB', n4)]);
    await store(
      bob,
      ([id, key]) => {
        const s = window.__pb.getState();
        const p = s.data.projects.find((x) => x.key === key);
        const doneCol = p.columns.find((c) => c.kind === 'done').id;
        s.moveStory(id, doneCol, 0);
        s.updateStory(id, { priority: 'urgent' });
      },
      [await storyId(bob, bobKey, n4), bobKey],
    );
    await Promise.all([sync(alice, 'alice'), sync(bob, 'bob')]);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const pick = async (page, key, n) => (await snap(page, key)).stories.find((s) => s.n === n);
    const a4 = await pick(alice, 'WEB', n4), b4 = await pick(bob, bobKey, n4);
    ok(a4.title === 'Pricing page (Alice renamed)' && a4.col === 'Done' && a4.priority === 'urgent', 'Alice has both changes');
    ok(JSON.stringify(a4) === JSON.stringify(b4), 'Bob has both changes');
    ok(repo.issues.get(n4).state === 'closed' && repo.issues.get(n4).labels.includes('priority: urgent'), 'GitHub issue closed + priority label');

    /* ------------------------------------------------------------------ 5 */
    console.log('5. Both create stories at the same moment: numbers never clash');
    const mk = (page, key, title) =>
      store(page, ([key, title]) => {
        const s = window.__pb.getState();
        const p = s.data.projects.find((x) => x.key === key);
        s.createStory(p.id, { title, columnId: p.columns.find((c) => c.kind === 'todo').id });
      }, [key, title]);
    await mk(alice, 'WEB', 'Alice new 1');
    await mk(alice, 'WEB', 'Alice new 2');
    await mk(bob, bobKey, 'Bob new 1');
    await Promise.all([sync(alice, 'alice'), sync(bob, 'bob')]);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const a5 = await snap(alice, 'WEB'), b5 = await snap(bob, bobKey);
    const nums = a5.stories.map((s) => s.n);
    ok(new Set(nums).size === nums.length, 'Alice: all numbers unique');
    ok(['Alice new 1', 'Alice new 2', 'Bob new 1'].every((t) => a5.stories.some((s) => s.title === t) && b5.stories.some((s) => s.title === t)), 'both see all three new stories');
    ok(a5.stories.every((s) => repo.issues.get(s.n)?.title === s.title), 'every local number matches its issue');
    ok(JSON.stringify(a5.stories) === JSON.stringify(b5.stories), 'Alice and Bob identical');

    /* ------------------------------------------------------------------ 6 */
    console.log('6. Sub tasks ↔ sub-issues');
    const parentN = a5.stories.find((s) => s.title === 'Alice new 1').n;
    await store(alice, ([key, parentId]) => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === key);
      s.createStory(p.id, { title: 'A sub task', parentId, columnId: p.columns.find((c) => c.kind === 'todo').id });
    }, ['WEB', await storyId(alice, 'WEB', parentN)]);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const subA = (await snap(alice, 'WEB')).stories.find((s) => s.title === 'A sub task');
    const subB = (await snap(bob, bobKey)).stories.find((s) => s.title === 'A sub task');
    ok(repo.parent.get(subA.n) === parentN, `GitHub: #${subA.n} is a sub-issue of #${parentN}`);
    ok(subB && subB.parent === parentN, 'Bob sees it as a sub task of the right parent');
    // Bob detaches it
    await store(bob, ([id]) => window.__pb.getState().setStoryParent(id, null), [await storyId(bob, bobKey, subA.n)]);
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    ok(!repo.parent.has(subA.n), 'detached on GitHub');
    ok((await pick(alice, 'WEB', subA.n)).parent === null, 'detached for Alice');

    /* ------------------------------------------------------------------ 7 */
    console.log('7. Notes: edits in different places merge; same line → conflict copy');
    const noteTitle = a5.notes[0];
    const setNote = (page, key, title, md) =>
      store(page, ([key, title, md]) => {
        const s = window.__pb.getState();
        const p = s.data.projects.find((x) => x.key === key);
        const n = s.data.notes.find((x) => x.projectId === p.id && x.title === title);
        const blocks = md.split('\n\n').map((t) => ({ type: 'paragraph', content: t }));
        s.updateNote(n.id, { content: blocks });
      }, [key, title, md]);
    await setNote(alice, 'WEB', noteTitle, 'Line one\n\nLine two\n\nLine three');
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    await setNote(alice, 'WEB', noteTitle, 'Line one EDITED BY ALICE\n\nLine two\n\nLine three');
    await setNote(bob, bobKey, noteTitle, 'Line one\n\nLine two\n\nLine three EDITED BY BOB');
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    const noteText = (page, key, title) =>
      page.evaluate(([key, title]) => {
        const s = window.__pb.getState();
        const p = s.data.projects.find((x) => x.key === key);
        const n = s.data.notes.find((x) => x.projectId === p.id && x.title === title);
        return n ? n.content.map((b) => (Array.isArray(b.content) ? b.content.map((c) => c.text ?? '').join('') : String(b.content ?? ''))).join('\n') : null;
      }, [key, title]);
    const ta = await noteText(alice, 'WEB', noteTitle), tb = await noteText(bob, bobKey, noteTitle);
    ok(ta.includes('EDITED BY ALICE') && ta.includes('EDITED BY BOB'), 'Alice: both edits merged');
    ok(tb.includes('EDITED BY ALICE') && tb.includes('EDITED BY BOB'), 'Bob: both edits merged');
    await setNote(alice, 'WEB', noteTitle, 'Clash A\n\nLine two');
    await setNote(bob, bobKey, noteTitle, 'Clash B\n\nLine two');
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    const b7 = await snap(bob, bobKey);
    ok(b7.notes.includes(`${noteTitle} (your conflicting copy)`), 'Bob (synced second) keeps his version as a copy');
    ok((await noteText(bob, bobKey, noteTitle)).includes('Clash A'), "the note itself has Alice's (first pushed) version");
    ok((await noteText(bob, bobKey, `${noteTitle} (your conflicting copy)`)).includes('Clash B'), "the copy has Bob's version");
    await sync(alice, 'alice');
    ok((await snap(alice, 'WEB')).notes.includes(`${noteTitle} (your conflicting copy)`), 'the copy is shared too (nothing hidden)');

    /* ------------------------------------------------------------------ 8 */
    console.log('8. Changes made on github.com');
    const n8 = a5.stories.find((s) => s.title === 'Bob new 1').n;
    const iss = repo.issues.get(n8);
    iss.title = 'Edited on github.com';
    iss.body = 'Body from GitHub\r\nsecond line';
    iss.labels = [...iss.labels, 'good first issue'];
    iss.updated_at = gh.stamp();
    const t = gh.stamp();
    const newIssue = { id: 99999, number: repo.nextNumber++, title: 'Created on github.com', body: null, state: 'open', state_reason: null, labels: ['bug'], milestone: null, created_at: t, updated_at: t };
    repo.issues.set(newIssue.number, newIssue);
    await sync(alice, 'alice');
    const a8 = await snap(alice, 'WEB');
    const e8 = a8.stories.find((s) => s.n === n8);
    ok(e8.title === 'Edited on github.com' && e8.body === 'Body from GitHub\nsecond line' && e8.labels.includes('good first issue'), 'edit on GitHub arrives (title, body, new label)');
    ok(a8.stories.some((s) => s.n === newIssue.number && s.title === 'Created on github.com' && s.col === 'To Do'), 'issue created on GitHub arrives with its number, in To Do');
    // Close as completed on GitHub
    iss.state = 'closed';
    iss.state_reason = 'completed';
    iss.updated_at = gh.stamp();
    await sync(alice, 'alice');
    ok((await pick(alice, 'WEB', n8)).col === 'Done', 'closed on GitHub → Done');
    iss.state = 'open';
    iss.state_reason = 'reopened';
    iss.updated_at = gh.stamp();
    await sync(alice, 'alice');
    ok((await pick(alice, 'WEB', n8)).col === 'To Do', 'reopened on GitHub → To Do');

    /* ------------------------------------------------------------------ 9 */
    console.log('9. Deleting, archiving, labels, columns, epics');
    const victim = a5.stories.find((s) => s.title === 'Alice new 2').n;
    await store(bob, ([id]) => window.__pb.getState().deleteStory(id), [await storyId(bob, bobKey, victim)]);
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    ok(!(await snap(alice, 'WEB')).stories.some((s) => s.n === victim), 'deleted by Bob → gone for Alice');
    ok(repo.issues.get(victim).state === 'closed' && repo.issues.get(victim).labels.includes('deleted in Boardpond'), 'GitHub: closed + "deleted in Boardpond"');
    // archive
    const arch = a5.stories.find((s) => s.title === 'Alice new 1').n;
    await store(alice, ([id]) => window.__pb.getState().archiveStories([id]), [await storyId(alice, 'WEB', arch)]);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    ok((await pick(bob, bobKey, arch)).archived, 'archived by Alice → archived for Bob');
    ok(repo.issues.get(arch).state_reason === 'not_planned', 'GitHub: closed as not planned');
    // label rename
    await store(alice, ([key]) => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === key);
      const l = p.labels.find((x) => x.name === 'Frontend');
      s.updateLabel(p.id, l.id, { name: 'Front-end' });
    }, ['WEB']);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const b9 = await snap(bob, bobKey);
    ok(b9.labels.includes('Front-end') && !b9.labels.includes('Frontend'), 'label rename reaches Bob');
    ok(repo.labels.has('front-end') && !repo.labels.has('frontend'), 'GitHub label renamed (issues keep it)');
    // column rename
    await store(bob, ([key]) => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === key);
      const c = p.columns.find((x) => x.kind === 'doing');
      s.updateColumn(p.id, c.id, { name: 'Doing' });
    }, [bobKey]);
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    ok((await snap(alice, 'WEB')).columns.some((c) => c.endsWith(':Doing:doing')), 'column rename reaches Alice');
    ok(repo.labels.has('status: doing') && !repo.labels.has('status: in progress'), 'status label renamed on GitHub');
    // epic deadline
    await store(alice, ([key]) => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === key);
      const e = s.data.epics.find((x) => x.projectId === p.id);
      s.updateEpic(e.id, { dueDate: '2027-03-01', color: '#e5484d' });
    }, ['WEB']);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    ok((await snap(bob, bobKey)).epics.some((e) => e.includes('|2027-03-01|#e5484d')), 'epic deadline + colour reach Bob');

    // due dates (kept in board.json)
    const dueN = a5.stories.find((x) => x.title === 'Bob new 1').n;
    const dueOf = (page, key, n) => page.evaluate(([key, n]) => { const d = window.__pb.getState().data; const p = d.projects.find((x) => x.key === key); return d.stories.find((x) => x.projectId === p.id && x.number === n)?.dueDate ?? null; }, [key, n]);
    await store(alice, ([id]) => window.__pb.getState().updateStory(id, { dueDate: '2027-02-14' }), [await storyId(alice, 'WEB', dueN)]);
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    ok((await dueOf(bob, bobKey, dueN)) === '2027-02-14', 'due date set by Alice reaches Bob');
    await store(bob, ([id]) => window.__pb.getState().updateStory(id, { dueDate: null }), [await storyId(bob, bobKey, dueN)]);
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    ok((await dueOf(alice, 'WEB', dueN)) === null, 'due date cleared by Bob is cleared for Alice');

    /* ----------------------------------------------------------------- 10 */
    console.log('9b. Attachments: files in the repo, links on the issue');
    const nA = (await snap(alice, 'WEB')).stories.find((s) => !s.archived && s.col !== 'Done').n;
    const big = Buffer.alloc(1536 * 1024, 7); // over 1 MB: downloaded through the git blob API
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANBAEB0DgJ5QAAAABJRU5ErkJggg==', 'base64');
    const attach = (page, id, files) =>
      page.evaluate(
        async ([id, files]) => {
          const m = await import('/src/platform/attachments.ts');
          const st = window.__pb.getState();
          const add = [];
          for (const f of files) {
            const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
            const a = { id: crypto.randomUUID(), name: f.name, type: f.type, size: bytes.length, createdAt: Date.now() };
            await m.putAttachment(a.id, new Blob([bytes], { type: f.type }));
            add.push(a);
          }
          const s = st.data.stories.find((x) => x.id === id);
          st.updateStory(id, { attachments: [...(s.attachments ?? []), ...add] });
          return add.map((a) => a.id);
        },
        [id, files],
      );
    const readAtt = (page, aid) =>
      page.evaluate(async (aid) => {
        const m = await import('/src/platform/attachments.ts');
        const b = await m.getAttachment(aid);
        if (!b) return null;
        const u = new Uint8Array(await b.arrayBuffer());
        let h = 0;
        for (const x of u) h = (h * 31 + x) >>> 0;
        return { size: u.length, hash: h };
      }, aid);
    const hashOf = (buf) => { let h = 0; for (const x of buf) h = (h * 31 + x) >>> 0; return h; };
    const aStory = await storyId(alice, 'WEB', nA);
    const descBefore = (await snap(alice, 'WEB')).stories.find((s) => s.n === nA).body;
    const [imgId, pdfId, oddId] = await attach(alice, aStory, [
      { name: 'diagram.png', type: 'image/png', b64: png.toString('base64') },
      { name: 'spec v2.pdf', type: 'application/pdf', b64: big.toString('base64') },
      { name: 'a:b.txt', type: 'text/plain', b64: Buffer.from('odd name').toString('base64') },
    ]);
    const w0 = gh.stats.graphqlWrites, c0 = repo.commits;
    await sync(alice, 'alice');
    ok(gh.stats.graphqlWrites - w0 === 1 && repo.commits - c0 === 1, `one request + one commit (${gh.stats.graphqlWrites - w0} / ${repo.commits - c0})`);
    const fileAt = (id, name) => repo.files.get(`.boardpond/attachments/${id}/${name}`);
    ok(fileAt(imgId, 'diagram.png')?.buf.equals(png), 'image committed byte for byte');
    ok(fileAt(pdfId, 'spec v2.pdf')?.buf.length === big.length, 'big file committed');
    ok(!!fileAt(oddId, 'a-b.txt'), 'odd file name made safe in the repo');
    const issueA = repo.issues.get(nA);
    ok(/<!-- boardpond:attachments/.test(issueA.body) && issueA.body.includes(`![diagram.png](https://github.com/alice/boardpond-web/blob/main/.boardpond/attachments/${imgId}/diagram.png?raw=true)`), 'issue shows the image inline');
    ok(issueA.body.includes('spec%20v2.pdf?raw=true') && issueA.body.includes('📎 [spec v2.pdf]'), 'issue links the other files');
    ok((await snap(alice, 'WEB')).stories.find((s) => s.n === nA).body === descBefore, "Alice's description is unchanged");
    await sync(bob, 'bob');
    const bStory = await storyId(bob, bobKey, nA);
    const bAtts = await bob.evaluate((id) => window.__pb.getState().data.stories.find((s) => s.id === id).attachments, bStory);
    ok(bAtts.map((a) => a.name).join('|') === 'diagram.png|spec v2.pdf|a-b.txt', `Bob gets the attachments (${bAtts.map((a) => a.name).join('|')})`);
    const bBig = await readAtt(bob, pdfId);
    ok(bBig && bBig.size === big.length && bBig.hash === hashOf(big), 'big file downloaded intact (git blob API)');
    ok(bAtts.find((a) => a.id === pdfId).size === big.length && bAtts.find((a) => a.id === imgId).type === 'image/png', 'size and type filled in');
    ok(!(await snap(bob, bobKey)).stories.find((s) => s.n === nA).body.includes('boardpond:attachments'), "the section isn't in Bob's description");

    // Bob removes the image while Alice edits the description
    await bob.evaluate(([id, aid]) => { const st = window.__pb.getState(); const s = st.data.stories.find((x) => x.id === id); st.updateStory(id, { attachments: s.attachments.filter((a) => a.id !== aid) }); }, [bStory, imgId]);
    await alice.evaluate(([id]) => window.__pb.getState().updateStory(id, { description: { blocks: [], text: 'Updated by Alice with attachments around' } }), [aStory]);
    await sync(bob, 'bob');
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    ok(!fileAt(imgId, 'diagram.png'), 'removed file deleted from the repo');
    const body2 = repo.issues.get(nA).body;
    ok(body2.startsWith('Updated by Alice') && !body2.includes('diagram.png') && body2.includes('spec v2.pdf'), 'issue: new description + remaining files');
    const aAtts = await alice.evaluate((id) => window.__pb.getState().data.stories.find((s) => s.id === id).attachments.map((a) => a.name), aStory);
    ok(aAtts.join('|') === 'spec v2.pdf|a:b.txt', `Alice has the removal (${aAtts.join('|')})`);
    // Someone edits the description on github.com, above the section
    const issA = repo.issues.get(nA);
    issA.body = issA.body.replace('Updated by Alice', 'Edited on github.com');
    issA.updated_at = gh.stamp();
    await sync(alice, 'alice');
    ok((await snap(alice, 'WEB')).stories.find((s) => s.n === nA).body === 'Edited on github.com with attachments around', 'github.com edit above the section comes through');
    ok((await alice.evaluate((id) => window.__pb.getState().data.stories.find((s) => s.id === id).attachments.length, aStory)) === 2, 'attachments kept');

    console.log('9c. References to stories, epics and notes are links on GitHub');
    const r_sa = await snap(alice, 'WEB');
    const r_target = r_sa.stories.find((s) => s.n !== nA && !s.archived);
    const r_epicName = r_sa.epics[0].split('|')[0];
    const r_noteTitle = r_sa.notes[0];
    const r_nR = r_sa.stories.find((s) => s.n !== nA && s.n !== r_target.n && !s.archived).n;
    const r_refMd = `Depends on [WEB-${r_target.n}](#pb:story/WEB-${r_target.n}), part of [${r_epicName}](#pb:epic/${encodeURIComponent(r_epicName)}), see [${r_noteTitle}](#pb:note/${encodeURIComponent(r_noteTitle)}).`;
    const r_rStory = await storyId(alice, 'WEB', r_nR);
    await alice.evaluate(async ([id, text]) => {
      const st = window.__pb.getState();
      st.updateStory(id, { description: { blocks: [], text } });
    }, [r_rStory, r_refMd]);
    await sync(alice, 'alice');
    const r_ghBody = repo.issues.get(r_nR).body;
    const r_ms = [...repo.milestones.values()].find((m) => m.title === r_epicName);
    ok(r_ghBody.includes(`[WEB-${r_target.n}](https://github.com/alice/boardpond-web/issues/${r_target.n})`), 'story → issue link');
    ok(r_ms && r_ghBody.includes(`(https://github.com/alice/boardpond-web/milestone/${r_ms.number})`), 'epic → milestone link');
    ok(/\(https:\/\/github\.com\/alice\/boardpond-web\/blob\/main\/\.boardpond\/notes\/[^)]+\.md\)/.test(r_ghBody), 'note → file link');
    ok(!r_ghBody.includes('#pb:'), 'no #pb: links left on GitHub');
    ok((await snap(alice, 'WEB')).stories.find((s) => s.n === r_nR).body === r_refMd.split('WEB-').join('KEY-'), "Alice's description keeps the references");
    await sync(bob, 'bob');
    const r_bobBody = (await bob.evaluate((id) => window.__pb.getState().data.stories.find((s) => s.id === id).description.text.trim(), await storyId(bob, bobKey, r_nR))).split(`${bobKey}-`).join('KEY-');
    ok(!r_bobBody.includes('[WEB-'), "Bob's references use his project's key, not Alice's");
    ok(r_bobBody === `Depends on [KEY-${r_target.n}](#pb:story/KEY-${r_target.n}), part of [${r_epicName}](#pb:epic/${encodeURIComponent(r_epicName)}), see [${r_noteTitle}](#pb:note/${encodeURIComponent(r_noteTitle)}).`, `Bob gets references with his own key (${r_bobBody})`);
    // A reference to a story that isn't on GitHub yet gets linked once it is
    const r_newId = await alice.evaluate(([key]) => {
      const st = window.__pb.getState();
      const p = st.data.projects.find((x) => x.key === key);
      return st.createStory(p.id, { columnId: p.columns[1].id, title: 'Referenced before it existed' }).id;
    }, ['WEB']);
    const r_newN = await alice.evaluate((id) => window.__pb.getState().data.stories.find((s) => s.id === id).number, r_newId);
    await alice.evaluate(([id, text]) => window.__pb.getState().updateStory(id, { description: { blocks: [], text } }), [r_rStory, r_refMd + ` And [WEB-${r_newN}](#pb:story/WEB-${r_newN}).`]);
    await sync(alice, 'alice');
    await sync(alice, 'alice');
    const r_nNum = [...repo.issues.values()].find((i) => i.title === 'Referenced before it existed')?.number;
    ok(r_nNum && repo.issues.get(r_nR).body.includes(`/issues/${r_nNum})`), `reference to a brand-new story is linked (#${r_nNum})`);
    // Epic description with a reference → milestone description link
    const r_eId = await alice.evaluate(([name]) => window.__pb.getState().data.epics.find((e) => e.name === name).id, [r_epicName]);
    await alice.evaluate(([id, text]) => window.__pb.getState().updateEpic(id, { description: { blocks: [], text } }), [r_eId, `Starts with [WEB-${r_target.n}](#pb:story/WEB-${r_target.n})`]);
    await sync(alice, 'alice');
    ok(repo.milestones.get(r_ms.number).description.includes(`/issues/${r_target.n})`), 'epic description → milestone description with issue link');

    console.log('10. Everything settles: no endless updates');
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const mark = gh.log.length;
    await sync(alice, 'alice');
    await sync(bob, 'bob');
    const writes = gh.log.slice(mark).filter((l) => !l.startsWith('GET'));
    ok(writes.length === 0, `a quiet sync makes no writes (${writes.length}${writes.length ? ': ' + writes.slice(0, 5).join(', ') : ''})`);
    const fa = await snap(alice, 'WEB'), fb = await snap(bob, bobKey);
    ok(JSON.stringify({ ...fa, key: 0 }) === JSON.stringify({ ...fb, key: 0 }), 'Alice and Bob end up identical');
    if (JSON.stringify({ ...fa, key: 0 }) !== JSON.stringify({ ...fb, key: 0 })) {
      for (const k of Object.keys(fa)) if (JSON.stringify(fa[k]) !== JSON.stringify(fb[k])) console.log('    differs:', k, JSON.stringify(fa[k].filter?.((x, i) => JSON.stringify(x) !== JSON.stringify(fb[k][i])) ?? fa[k]), '\n            ', JSON.stringify(fb[k].filter?.((x, i) => JSON.stringify(x) !== JSON.stringify(fa[k][i])) ?? fb[k]));
    }

    /* ----------------------------------------------------------------- 11 */
    console.log('11. Carol has read-only access');
    repo.collaborators.set('carol', 'pull');
    const carol = await person('carol', { token: 'carol-token', user: gh.users['carol-token'] });
    await carol.click('.ghs button:has-text("Open a project from GitHub")');
    await carol.locator('.ghs-repo', { hasText: 'alice/boardpond-web' }).click();
    await carol.waitForSelector('.ghs-status.ok', { timeout: 20000 });
    await sync(carol, 'carol');
    ok((await carol.locator('.ghs-prow.linked').innerText()).includes('read-only'), 'marked read-only');
    const ck = await carol.evaluate(() => {
      const d = window.__pb.getState().data;
      return d.projects.find((p) => p.id === d.settings.activeProjectId).key;
    });
    const fc = await snap(carol, ck);
    ok(JSON.stringify(fc.stories) === JSON.stringify(fa.stories), 'Carol sees the same board');
    const m2 = gh.log.length;
    await store(carol, ([key]) => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === key);
      s.createStory(p.id, { title: 'Carol local only', columnId: p.columns[1].id });
    }, [ck]);
    await sync(carol, 'carol');
    ok(gh.log.slice(m2).every((l) => l.startsWith('GET')), 'Carol never tries to write');
    ok((await links(carol))[0].error === null, 'and gets no errors');

    /* ----------------------------------------------------------------- 13 */
    console.log('13. A second project, linked to a repo that already has issues');
    const mobile = gh.makeRepo('alice', 'mobile-app');
    for (const [title, state] of [['Existing open issue A', 'open'], ['Existing open issue B', 'open'], ['Old closed issue', 'closed']]) {
      const t = gh.stamp();
      const n = mobile.nextNumber++;
      mobile.issues.set(n, { id: 50000 + n, number: n, title, body: 'from before', state, state_reason: state === 'closed' ? 'completed' : null, labels: ['bug'], milestone: null, created_at: t, updated_at: t });
    }
    const second = await alice.evaluate(() => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key !== 'WEB') ?? null;
      if (p) return p.key;
      s.createProject({ name: 'Mobile', key: 'MOB' });
      return 'MOB';
    });
    // make sure it has a few stories with low numbers (they clash with #1, #2)
    for (const t of ['Local one', 'Local two', 'Local three']) await mk(alice, second, t);
    const m0 = await snap(alice, second);
    const pname = m0.name;
    await alice.locator('.ghs-prow', { hasText: pname }).locator('button', { hasText: 'Connect to GitHub' }).click();
    await alice.selectOption('.ghs select:has(option[value="open"])', 'open');
    // repo already linked to Website is refused
    await alice.locator('.ghs-repo', { hasText: 'alice/boardpond-web' }).click();
    await alice.waitForSelector('.ghs-error:not(:empty)');
    ok(/already/i.test(await alice.locator('.ghs-error').innerText()), 'a repo that is already linked is refused');
    await alice.locator('.ghs-repo', { hasText: 'alice/mobile-app' }).click();
    for (let i = 0; i < 100 && (await links(alice)).length < 2; i++) await sleep(150);
    await sync(alice, 'alice');
    await sync(alice, 'alice');
    const m1 = await snap(alice, second);
    ok(m1.stories.some((x) => x.n === 1 && x.title === 'Existing open issue A') && m1.stories.some((x) => x.n === 2 && x.title === 'Existing open issue B'), 'open issues come in with their own numbers');
    ok(!m1.stories.some((x) => x.title === 'Old closed issue'), 'closed issue skipped (mode: open issues)');
    ok(m1.stories.length === m0.stories.length + 2, `all ${m0.stories.length} local stories kept`);
    ok(new Set(m1.stories.map((x) => x.n)).size === m1.stories.length, 'no duplicate numbers after renumbering');
    ok(m1.stories.every((x) => mobile.issues.get(x.n)?.title === x.title), 'every story number = its issue number');
    ok(!mobile.issues.has(3) || mobile.issues.get(3).title === 'Old closed issue', 'the closed issue was not overwritten');
    const ls = await links(alice);
    ok(ls.length === 2 && ls.every((l) => !l.error), 'two linked projects, both healthy');
    ok((await alice.locator('.ghs-prow.linked').count()) === 2, 'both shown as linked');
    // a change in each project goes to the right repo
    await mk(alice, 'WEB', 'Goes to web repo');
    await mk(alice, second, 'Goes to mobile repo');
    await sync(alice, 'alice');
    ok([...repo.issues.values()].some((i) => i.title === 'Goes to web repo') && ![...repo.issues.values()].some((i) => i.title === 'Goes to mobile repo'), 'web story → web repo only');
    ok([...mobile.issues.values()].some((i) => i.title === 'Goes to mobile repo') && ![...mobile.issues.values()].some((i) => i.title === 'Goes to web repo'), 'mobile story → mobile repo only');
    await sync(bob, 'bob');
    ok((await snap(bob, bobKey)).stories.some((x) => x.title === 'Goes to web repo'), 'Bob gets the web story');
    ok(!(await snap(bob, bobKey)).stories.some((x) => x.title === 'Goes to mobile repo'), "Bob doesn't get the other project's story");

    /* ----------------------------------------------------------------- 14 */
    console.log('14. Network failures in the middle of a sync');
    const count = (title) => [...repo.issues.values()].filter((i) => i.title === title).length;
    for (const mode of ['hang', 'drop']) {
      // a) GitHub creates the issue, but the answer never arrives (hang → timeout; drop → the browser may resend it)
      const title = `Lost answer (${mode})`;
      gh.faults.push({ method: 'POST', path: /^\/graphql$/, mode }); // the request that creates the issue
      await mk(alice, 'WEB', title);
      await sync(alice, 'alice');
      await sync(alice, 'alice');
      await sync(alice, 'alice');
      const open = [...repo.issues.values()].filter((i) => i.title === title && !i.labels.includes('deleted in Boardpond'));
      ok(open.length === 1, `${mode}: exactly one live issue (${count(title)} created)`);
      const lost = (await snap(alice, 'WEB')).stories.filter((x) => x.title === title);
      ok(lost.length === 1 && open[0] && lost[0].n === open[0].number, `${mode}: one story, with that issue's number`);
      ok(!(await links(alice)).find((l) => l.repo === 'alice/boardpond-web').error, `${mode}: no error left`);
    }
    // b) created, but closing it fails
    gh.faults.push({ method: 'POST', path: /^\/graphql$/, mode: 'error', skip: 1 }); // the follow-up request (close + commit)
    await alice.evaluate(() => {
      const s = window.__pb.getState();
      const p = s.data.projects.find((x) => x.key === 'WEB');
      s.createStory(p.id, { title: 'Done right away', columnId: p.columns.find((c) => c.kind === 'done').id });
    });
    await sync(alice, 'alice');
    await sync(alice, 'alice');
    ok(count('Done right away') === 1, 'no duplicate when a step after creating fails');
    const dra = [...repo.issues.values()].find((i) => i.title === 'Done right away');
    ok(dra.state === 'closed', 'the issue gets closed on the retry');
    await sync(bob, 'bob');
    ok((await snap(bob, bobKey)).stories.filter((x) => x.title.startsWith('Lost answer')).length === 2 && (await snap(bob, bobKey)).stories.find((x) => x.title === 'Done right away')?.col === 'Done', 'Bob gets both, correctly');

    /* ----------------------------------------------------------------- 12 */
    console.log('12. UI');
    await alice.screenshot({ path: path.join(SHOTS, 'ghs-alice.png') });
    await bob.locator('.nav-main', { hasText: /^Board/ }).click();
    await bob.locator('.segmented button[title="Board"]').click();
    await bob.screenshot({ path: path.join(SHOTS, 'ghs-bob-board.png') });
    // "Open issue on GitHub" story menu item exists
    await bob.locator('.card-wrap').first().click({ button: 'right' });
    ok((await bob.locator('.ctx-menu').innerText()).includes('Open issue on GitHub'), 'story menu has "Open issue on GitHub"');
    await bob.keyboard.press('Escape');

    ok(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 5).join(' | ') : ''}`);
  } catch (e) {
    failures++;
    console.log('  ✗ CRASH', e.stack || e);
  } finally {
    console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'} · ${gh.log.length} API calls · ${gh.stats.graphqlWrites} GraphQL writes · ${gh.stats.staleCommits} commits retried after a teammate's commit`);
    await browser.close();
    gh.server.close();
    process.exit(failures ? 1 : 0);
  }
})();
