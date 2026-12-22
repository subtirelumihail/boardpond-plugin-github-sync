import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeMap, mergeRecord, mergeText, pick } from '../src/merge.ts';

test('pick: one side changed wins, both changed → preferred side', () => {
  assert.equal(pick('a', 'b', 'a', 'remote').value, 'b');
  assert.equal(pick('a', 'a', 'c', 'local').value, 'c');
  assert.equal(pick('a', 'b', 'c', 'local').value, 'b');
  assert.equal(pick('a', 'b', 'c', 'remote').value, 'c');
  assert.equal(pick(undefined, 'b', 'c', 'remote').value, 'c');
});

test('mergeRecord: independent fields from both sides survive', () => {
  const base = { title: 'T', column: 'todo', labels: ['x'] };
  const local = { title: 'T2', column: 'todo', labels: ['x'] };
  const remote = { title: 'T', column: 'done', labels: ['x', 'y'] };
  assert.deepEqual(mergeRecord(base, local, remote, 'remote'), { title: 'T2', column: 'done', labels: ['x', 'y'] });
});

test('mergeMap: adds, deletes and edits', () => {
  const base = { a: 1, b: 2, c: 3 };
  const local = { a: 10, b: 2, d: 4 }; // edit a, delete c, add d
  const remote = { a: 1, c: 3, e: 5 }; // delete b, add e
  assert.deepEqual(mergeMap(base, local, remote, 'remote'), { a: 10, d: 4, e: 5 });
  // edit beats delete
  assert.deepEqual(mergeMap({ a: 1 }, { a: 2 }, {}, 'remote'), { a: 2 });
});

test('mergeText: edits in different places merge', () => {
  const base = 'one\ntwo\nthree\nfour\nfive';
  const local = 'ONE\ntwo\nthree\nfour\nfive';
  const remote = 'one\ntwo\nthree\nfour\nFIVE\nsix';
  assert.deepEqual(mergeText(base, local, remote), { text: 'ONE\ntwo\nthree\nfour\nFIVE\nsix', conflict: false });
});

test('mergeText: same line changed differently is a conflict', () => {
  const r = mergeText('a\nb\nc', 'a\nB1\nc', 'a\nB2\nc');
  assert.equal(r.conflict, true);
});

test('mergeText: identical change on both sides is fine', () => {
  assert.deepEqual(mergeText('a\nb\nc', 'a\nX\nc\nd', 'a\nX\nc'), { text: 'a\nX\nc\nd', conflict: false });
});

test('mergeText: inserts at different places, delete vs edit elsewhere', () => {
  const base = ['# Title', '', 'para 1', '', 'para 2', '', 'para 3'].join('\n');
  const local = ['# Title', '', 'para 1', 'added by me', '', 'para 2', '', 'para 3'].join('\n');
  const remote = ['# Title', '', 'para 1', '', 'para 2', '', 'para 3 edited'].join('\n');
  const r = mergeText(base, local, remote);
  assert.equal(r.conflict, false);
  assert.equal(r.text, ['# Title', '', 'para 1', 'added by me', '', 'para 2', '', 'para 3 edited'].join('\n'));
});

import { attachmentKey, issueBody, splitIssueBody } from '../src/model.ts';

test('issue body: attachments section round-trips and stays out of the description', () => {
  const url = (p: string) => `https://github.com/o/r/blob/main/${p.split('/').map(encodeURIComponent).join('/')}?raw=true`;
  const keys = [attachmentKey({ id: 'a1', name: 'shot.png' }), attachmentKey({ id: 'b2', name: 'spec v2.pdf' }), attachmentKey({ id: 'c3', name: 'a:b.txt' })];
  const body = issueBody('Hello\n\nworld', keys, url);
  assert.match(body, /!\[shot\.png\]\(https:\/\/github\.com\/o\/r\/blob\/main\/\.boardpond\/attachments\/a1\/shot\.png\?raw=true\)/);
  const back = splitIssueBody(body);
  assert.equal(back.body, 'Hello\n\nworld');
  assert.deepEqual(back.attachments, ['a1/shot.png', 'b2/spec v2.pdf', 'c3/a-b.txt']);
  assert.deepEqual(splitIssueBody('Just text').attachments, []);
  assert.equal(issueBody('x', [], url), 'x');
  assert.equal(splitIssueBody(issueBody('', keys, url)).body, '');
});

import { fromGitHubLinks, toGitHubLinks } from '../src/model.ts';

test('references: #pb: links ↔ GitHub links round-trip exactly', () => {
  const repo = 'https://github.com/o/r';
  const md = 'See [WEB-12](#pb:story/WEB-12), epic [Pay ments](#pb:epic/Pay%20ments), note [Ideas](#pb:note/Ideas) and [X-1](#pb:story/X-1).';
  const out = toGitHubLinks(md, (kind, ref) =>
    kind === 'story' ? (ref === 'WEB-12' ? `${repo}/issues/12` : null) : kind === 'epic' ? `${repo}/milestone/3` : `${repo}/blob/main/.boardpond/notes/ideas-ab12.md`,
  );
  assert.equal(out, `See [WEB-12](${repo}/issues/12), epic [Pay ments](${repo}/milestone/3), note [Ideas](${repo}/blob/main/.boardpond/notes/ideas-ab12.md) and [X-1](#pb:story/X-1).`);
  const back = fromGitHubLinks(out, repo, { issue: (n) => (n === 12 ? 'WEB-12' : null), milestone: () => 'Pay ments', notePath: (p) => (p.endsWith('ideas-ab12.md') ? 'Ideas' : null) });
  assert.equal(back, md);
  // A teammate whose copy has another key reads it with theirs
  assert.equal(fromGitHubLinks(`[WEB-12](${repo}/issues/12)`, repo, { issue: () => 'WE2-12', milestone: () => null, notePath: () => null }), '[WE2-12](#pb:story/WE2-12)');
  // Other repos' links and unknown issues are left alone
  const other = `[x](https://github.com/other/repo/issues/12) [y](${repo}/issues/99)`;
  assert.equal(fromGitHubLinks(other, repo, { issue: () => null, milestone: () => null, notePath: () => null }), other);
});

import { isDeletedLabel, parseBoard } from '../src/model.ts';

test('repos set up before the rename to Boardpond still read', () => {
  const old = 'Text\n\n<!-- projectboard:attachments (generated, edits here are replaced) -->\n---\n**Attachments**\n\n![a.png](https://github.com/o/r/blob/main/.projectboard/attachments/x1/a.png?raw=true)';
  assert.deepEqual(splitIssueBody(old), { body: 'Text', attachments: ['x1/a.png'] });
  assert.equal(
    fromGitHubLinks('[Ideas](https://github.com/o/r/blob/main/.projectboard/notes/ideas.md)', 'https://github.com/o/r', { issue: () => null, milestone: () => null, notePath: (p) => (p === '.projectboard/notes/ideas.md' ? 'Ideas' : null) }),
    '[Ideas](#pb:note/Ideas)',
  );
  assert.ok(isDeletedLabel('deleted in Boardpond') && isDeletedLabel('Deleted in Boardpond'));
  const b = parseBoard(JSON.stringify({ format: 'projectboard-board', version: 1, project: { name: 'x', key: 'X', color: '#000' }, columns: [] }));
  assert.equal(b?.format, 'projectboard-board');
  // and the attachments section of a legacy repo points into its own folder
  assert.match(issueBody('', ['x1/a.png'], (p) => p, '.projectboard'), /\.projectboard\/attachments\/x1\/a\.png/);
});
