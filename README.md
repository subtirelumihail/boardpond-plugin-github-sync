# GitHub Sync for Boardpond

Share Boardpond projects with your team through a **private GitHub repository**. Everyone with access to the repo opens the project in their own Boardpond. Nothing is sent or received on its own: press **Sync** (in the sidebar, above Settings) to send your changes and get your teammates'.

- **Stories are GitHub issues** with the same number: `WEB-12` is issue `#12`. Numbers can never clash between teammates, because GitHub hands them out.
- People who don't use Boardpond can work from github.com. Issues they create, edit, close or reopen show up on the board.
- **Notes** and the **board layout** (columns, card order, epic colours) are files in the repo under `.boardpond/`, with history. Repos set up before the rename to Boardpond keep their `.projectboard/` folder; the plugin reads and writes it as before.
- Connect as many projects as you like, each to its own repo.
- No server in between. The app talks to GitHub directly with your token, which stays on your computer.

## Install

Build it (`npm install && npm run build`), then in Boardpond open **Plugins → Install from folder…** and pick this folder. Once it's published on GitHub, install it with `owner/projectboard-plugin-github-sync`.

## Syncing

The **Sync** button sits in the sidebar, above Settings. It appears only while the open project is connected to a repo, shows when that project last synced, and is only enabled when there is something to sync:

- **↑ n**: changes you made here that haven't been sent yet (stories, epics, labels, notes, deleted items, the board layout).
- **↓ n**: changes on GitHub you haven't received yet. The plugin looks for them every minute and when you switch back to the app. It only reads (cached requests, which are free) and changes nothing until you press Sync.

Pressing it syncs the open project both ways. **Sync now** on the plugin page does the same for any connected project.

**References.** A reference to a story, epic or note in a description becomes a real link on GitHub. A story links to its issue, and GitHub shows "mentioned in" on the linked issue. An epic links to its milestone and a note to its file in the repo. Links back to this repo turn into references again when synced in, using each person's own project key. A reference to something not on GitHub yet, such as a brand-new story or another project, is linked as soon as it is.

**Attachments.** GitHub's API can't upload files to issues, so a story's attachments are committed to the repo, in the sync's single commit, and listed at the end of the issue after a hidden marker: images inline, other files as links. Everyone with access to the repo sees them. A teammate's sync downloads them into their story, and removing one removes the file from the repo. Edit the issue's text above that section; the section itself is rewritten on each sync. Files over 25 MB stay on your computer. Many large files can take more than one sync to upload.

A sync first reads what changed, then sends **everything in one request**. All issue changes go in one GraphQL request (creates, edits, close/reopen, sub-issues, deletes), with **all file changes (notes, board layout) in one commit** in that same request. If the sync creates new stories, there's one follow-up request: closing those issues, linking them as sub-issues, and the commit need the numbers GitHub has just assigned. The commit only goes through if nobody committed in the meantime. If someone did, their files are merged and the commit is retried. A new label of your own, or a new epic (milestone), takes one extra call the first time, because GitHub's GraphQL API can't create milestones. The plugin's own labels are created once, on the first sync.

## Set up (one minute)

1. **Plugins → 🐙 GitHub Sync → Create a token on GitHub.** The token page opens with everything filled in. Click **Generate token**, copy it and paste it into the plugin.
2. Next to a project, click **Connect to GitHub → Create private repo & connect.** Done.

To bring a teammate in, add them as a collaborator on the repo (GitHub → repo → Settings → Collaborators). In their Boardpond they connect their own token and click **Open a project from GitHub**, then pick the repo.

You can also connect a project to a repo that **already has issues**. Choose whether to bring in its open issues, all issues, or only new ones. Your stories are added as new issues.

## What maps to what

| Boardpond | GitHub |
| --- | --- |
| Story `KEY-12` | Issue `#12` (title, description ↔ body) |
| Column | `status: <column>` label. Stories in a *Done* column are closed issues. |
| Type, priority | `type: bug`, `priority: high` labels |
| Labels | Labels (renames carry over) |
| Epic | Milestone (deadline = due date) |
| Sub task | Sub-issue |
| Archived | Closed as *not planned*, with the `archived` label |
| Deleted | Closed as *not planned*, with the `deleted in Boardpond` label. Teammates' copies are deleted too. |
| Notes | `.boardpond/notes/<title>-<id>.md` (Markdown) |
| Due dates, columns, card order, epic colours, project name/key | `.boardpond/board.json` (issues have no due date) |

Closing an issue on GitHub moves the story to Done. Reopening it moves it back to the first *To Do* column.

## Conflicts

- **Different fields of the same story** (you move it, a teammate renames it): both changes are kept.
- **The same field**: the most recent change wins.
- **Notes** merge line by line, like git. If you both changed the same lines, the version that reached GitHub first stays. The other person keeps theirs as a separate note called *"… (your conflicting copy)"*. Nothing is lost.
- **Story numbers**: a story created offline gets a temporary number. When it syncs it takes its issue's number, and any local story in the way moves to a free number. If a teammate already used the number you had, the plugin lists the change under *Recent activity*.
- **The connection drops while creating an issue**: the plugin remembers what it was creating. On the next sync it adopts the issue, or closes the accidental copy, so you never get duplicates.
- If you already have a project with the same key (for example `WEB`), the opened project gets another key here (`WEB2`). It keeps `WEB` for everyone else.

## Permissions and limits

- The token needs the **`repo`** scope (classic token), or a fine-grained token with *Issues*, *Contents* and *Metadata* access to the repos you sync.
- People with **read-only** access get every change, but nothing they do is sent. The plugin marks the project *read-only*.
- GitHub allows 5,000 requests per hour. A sync with no changes costs almost nothing, because cached answers (HTTP 304) don't count.
- Comments on issues aren't shown in Boardpond. The *created* date of a story stays on each computer.
- Moving an issue to another repo on GitHub removes it from the board.

## Develop

```bash
npm install
npm run check        # typecheck + unit tests + build + manifest check
npm run dev          # rebuild on change; click ↻ next to the plugin in Boardpond
```

**End-to-end tests:** `test/e2e/sync-button.cjs` checks the sidebar button (nothing is sent on its own, counts, incoming changes applied only on Sync). `test/e2e/two-people.cjs` runs three people (Alice, Bob, read-only Carol) in real browsers against `test/fake-github.mjs`, an in-memory imitation of the GitHub API. They cover concurrent edits, numbering, sub-issues, note merges and conflicts, edits on github.com, deletes, renames, several projects, and dropped connections. Start Boardpond's web dev server (`pnpm dev` in the Boardpond repo), then:

```bash
npm run build && npm run e2e   # APP=… to point at another URL; CHROME=/path/to/chrome to use your own Chrome
```

`npm run fake-github` starts the fake server on port 4555. Set the plugin's `apiBase` storage key to `http://localhost:4555` to try the plugin by hand without touching GitHub (tokens: `alice-token`, `bob-token`, `carol-token`).

| File | |
| --- | --- |
| `src/main.ts` | Setup screens, the Sync button (counts what's waiting; syncs one run at a time) |
| `src/engine.ts` | One sync run for one linked project: board file → labels → milestones → pull issues → push stories → board file → notes |
| `src/model.ts` | How stories map to issues, `board.json`, note files |
| `src/merge.ts` | Three-way merge of fields and of text |
| `src/github.ts` | Small GitHub client: REST reads (pagination, ETags, rate limit, timeouts) and GraphQL for batched writes |
