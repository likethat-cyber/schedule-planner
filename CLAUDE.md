# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

חילו"זון הזמן, "the time snail" with לו"ז (schedule) inside, so the quote mark in the name is on purpose (called Rehearsal Planner until Build 149 and LUZLUZ until Build 160; the repo, the Worker, the browser database and the calendar UIDs keep the old name, because changing those would break them): a shared scheduling tool for a musical production (producers, directors, instructors, chiefs of section, cast, orchestra). The UI is in English, but productions, scripts and names are often Hebrew, so parsing and display must handle RTL text and both languages.

It is a Cloudflare Worker with static assets. There is no build step, no package.json, no dependencies to install, no linter and no tests.

- `public/index.html`: the whole app in one file (about 4,700 lines): CSS, markup and one inline `<script>`. pdf.js and mammoth are loaded from cdnjs.
- `src/worker.js`: serves `/api/*` through a single Durable Object (`Store`, SQLite-backed, one instance named `main`). Every other path goes to the static assets.
- `wrangler.jsonc`: binds it together. `name` must match the Worker's name in the Cloudflare dashboard. Adding a Durable Object class needs a new migration tag.

## Commands

- Run locally: `npx wrangler dev`, which serves the page and the `/api` store together.
- Deploy: `npx wrangler deploy`. Cloudflare's Git integration also runs this on every push to `main`, so pushing to `main` is deploying.
- Without wrangler, opening `public/index.html` directly still works: the page falls back to `localStorage` ("Saved in this browser only").

## Cast and orchestra go together

The owner's standing rule: every improvement to the cast's experience is made for the players too, by default, unless she says otherwise or it makes no sense for them (choreo, for example). Ask her when unsure. The Orchestra tab (`tabOrch`) has the same parts in the same order as the Production Plan page: `orchPlannerCard` (figures, freezing, history, the tables by rehearsal and by song), `orchDayPanel` with `orchEvRow` beside the calendar, `orchGroupsCard`. The orchestra's groups, frozen days and history live in `plan.orch`.

Never show "+5" for what does not fit: `moreHTML()` shows the first few and an arrow that opens the rest.

## A bug is fixed everywhere at once

The owner's standing rule: a fix leaves no leftovers. Before fixing, list every route by which the wrong thing can appear, and close all of them through one shared function: both planners (cast and orchestra), a restored plan, a compensation, the event forms, publishing (all, a day, an event), changed settings, frozen events, and what is already saved or already published by an older version. Add a test that goes through all the routes.

The rehearsal's hours are the example: `hoursOf`, `evOff`, `moveInside`, `hoursInPlan`, `offList`, `fixHours`. Suggested events outside them are moved inside, never removed; only an event by hand may be outside.

## Past rehearsals

What took place stays: `dayBegan()` days are never replanned or restored over. A past event has a "Completed" tick (`doneBox`); taking it off adds the time that is still needed to the allocation (`markUndone`, `e.undone`), and putting it back takes the time off (`markDone`).

## Deadlines

`plan.dues` are deadlines, not events: they take no time in the plan and need no publishing. They show on the three calendars, in Coming up, in the calendar feed and as a reminder on every page (`dueBanner()`) for the people they are for. `who` is kept up to date by `syncDues()` because the Worker reads it.

## Text

No explanations in small grey text. Grey is for data only (dates, counts, places, statuses).

## Notices

Every notice (`.note`) can be put away: `gotButtons()` adds Got it after each drawing. Give a message kept in `ui.x` a `data-clr="x"`, a notice about a chosen file `data-mem`, and a notice whose numbers change often a stable `data-nk`. Never notify about nothing (0 over, 0 left): compare the rounded number that is shown.

## Look

A comic book: ink outlines and a hard shadow on what can be pressed, quiet tables. Colours are tokens in `:root`, light and dark; fonts are Fredoka and Rubik, which have Hebrew. The snail is one inline SVG in the header, reused by `snailSVG()` for the crawling snail (`snailRun()`) and by `bigMark()`; `favicon.svg`, `favicon.ico` and `apple-touch-icon.png` are made from it.

## Build stamp and commits

Every change to the app bumps the build stamp in `public/index.html` (`id="buildStamp"`, e.g. `Build 2026-12-07 · 67`): increment the number and set today's date. The commit message starts with the same number, `Build N: ` followed by a plain-language description of the behaviour change (see `git log`).

## Who may enter (`src/worker.js`, `account()` and `refuse()`)

Everything under `/api` is private unless its first word is in `OPEN`; without a login it answers 401. Keep it that way: a new address is private by default.

- Logging in = email + a sign-up link of a production (`/#join=<token>`). `POST /api/login` answers `{signup:true}` for an email it does not know, and the page goes on to `POST /api/signup`. A link opens its own screen (`viewInvite`: Log in / Sign up, named after the production, which `POST /api/link` gives); the home page (`viewLogin`) is for whoever comes without one. The browser gets a random key in an HttpOnly cookie (`rp_s`); only its SHA-256 is stored (`sessions`).
- Links are per production (`links`), made and turned off by the admin only (`/api/links/:prod`, `/api/links/:prod/off`). A new link never replaces the earlier ones.
- The admin (`ADMIN`) enters with her own link; a browser where she did that once is remembered (`devices`, cookie `rp_a`, kept after logout), and there any production's link opens her account too. The code holds only its SHA-256 (`ADMIN_LINK`). To replace it, generate a new token and change the hash. Never write the token itself in the repo: the repo is public.
- `allowed()` = productions where the person has a position, plus the ones opened with a link or created (`access`). Sync and documents are filtered by it; `refuse()` holds the rules for saving (own details, producers for their members, only a producer makes somebody else a producer). Members are trusted to say about themselves that they are in the Production's UM: the `producer` flag lets them take the Producer position and create productions.
- `POST /api/remove {id, prod}` takes a person out of a production; whoever is in no other one is deleted (`forget()`): record, logins, access, calendar log. Only the id stays in `forgotten`, so open pages drop them. On the page `dropFromPlan()` takes them out of the plan and the published schedule.
- A login ends a month after the last performance of the person's last production (`ended()`).
- `POST /api/adopt` keeps the logins from before the links; it closes on `ADOPT_UNTIL` and can then be deleted.
- On the page `ui.cloud` means "the live site": strict login. A file or an artifact copy has no server and keeps the old local sign-up.

## Storage API (`src/worker.js`)

One table `docs(col, id, data, rev, updated)` with three collections: `people`, `productions`, `plan` (one plan document per production, keyed by the production id).

- `GET /api/sync?since=T&plan=ID[&force=1]`: every person and production changed since `T`, plus that one plan. The page polls this every few seconds while visible.
- `GET /api/doc/:col/:id`: one document.
- `PUT /api/doc/:col/:id` with `{data, base}`: optimistic concurrency. `base` omitted = overwrite; `base: 0` = create only; `base: rev` = update only if still at that rev. On a mismatch it returns 409 with the current `data` and `rev`, and the page merges and retries.
- `GET /api/cal/:prod/:token.ics`: **ככהלנדר**, a person's calendar subscription feed. `token` is `people/<id>.cal`, made in the page's ככהלנדר card. It holds the person's events from the *published* schedule (`plan.pub.cast` / `.orch`, filtered by each event's `who`), never the draft. The page keeps the people of what is published up to date (`pubLive()`, `syncPub()`, from each event's `src`); dates, times, places and parts change only by publishing. An unknown or old token, a non-member, or nothing published returns an empty calendar (200), never an error, because calendar apps keep their last copy when a fetch fails and stale events would never disappear. Each fetch is logged in the `feeds` table.
- `GET /api/cal-status/:prod`: `{status: {personId: lastFetchMs}}` for current tokens; producers see it as chips on the People page.
- Non-GET requests from another origin are rejected; documents are capped at 1.5 MB.

## Architecture of `public/index.html`

The script is divided by banner comments like `/* ---------- calendar and capacity maths ---------- */`; grep for `/\* -{5,}` to get an outline. Comments describe behaviour in plain domain language; keep that style.

State and rendering:
- `S = {people, prods, plan}` is the data; `ui` holds all view state (current view and tab, drafts, edit modes, calendar cursors).
- Rendering is whole-view re-render from strings: `render()` → `renderNow()` sets `#view.innerHTML = currentView()`, then restores scroll positions and calls `freeze()`. Views are functions returning HTML (`viewLogin`, `viewSignup`, `viewPick`, `viewPeople`, `viewProducer`, `viewAvail`, `tabScript`, `tabSections`, `tabCast`, `planCard`, ...). Always pass user text through `esc()`.
- Events are delegated on `document`: clicks go through one big `switch` on `data-act` (section "click handling"; orchestra actions are prefixed `o-` and handled by `orchAct`), and field changes through the `change`/`input` handlers in "form and field changes".
- `commit()` = save the plan and re-render; `refresh(remote)` skips re-rendering while the user is typing or has a draft open, so remote updates don't clobber input.
- Edit mode: cards are read-only until their Edit button is pressed (`startEdit`/`saveEdit`/`cancelEdit`, snapshots in `ui.snap`). Leaving a page with unsaved edits goes through `leaveDialog`.

Storage on the page:
- `initStore()` tries, in order: `window.claude.use('db')` (when hosted as a Claude artifact), then `cloudDb()` (the Worker's `/api`, wrapped to look like the same `collection().onSnapshot` / `doc().set` interface), then `localStorage`. The comment above `cloudDb()` still mentions "Pages Function + D1"; it is actually the Durable Object.
- Concurrent edits are reconciled with a three-way merge (`merge3` / `mergeVal`) against the last version seen from the store, so the user's own changes win only where they changed something.
- `normPlan()` fills defaults into old plan documents; when you add a field to `emptyPlan()`, make sure old plans load through `normPlan` without it.

Domain pipeline (roughly the order a production is set up):
1. Script import: `readScriptFile` (PDF via pdf.js with visual-Hebrew fixing, .docx via mammoth, legacy .doc, text in UTF-8/UTF-16/Windows-1255) → `parseScript`, which finds scenes, songs and characters in English or Hebrew stage-play and screenplay layouts. Alternatively a parts list or character matrix from .xlsx/.csv (`readXlsx` is a hand-written unzip and XML reader, no library) → `parsePartsSheets` / `parseMatrix`.
2. Parts ("scenes" in code: songs, scenes, videos) are grouped into sections, each with a Chief of Section (`cofPerson`). Characters are matched across spellings by a normalised key.
3. People sign up with positions (roles, characters, instructors, assistants) and enter availability limitations (the "avail" view).
4. Timeframe: periods (`reg`, `runs`, `perf`) painted on the calendar, regular rehearsal weekdays, and the ACT 1 Run. Act 1 is never rehearsed after its run (hard); a later act is rehearsed after it, or before it only in time that would stay empty (`actDayOk()`, `actSoft` in the planner).
   The Admin tab can import a schedule file (`parseRehearsals`, `rhMatch`, `rhEvent`, `rhAdopt`; absences: `parseAbsences`; a file of limitations: `parseLimits`): events by hand with `imp` (the import they came with) and `insts` (their exact instructors), and `frame.exact` = `[{d,s,l}]`, the exact rehearsal dates with their hours, which replaces weekdays, frequency and sub-periods in `planDayMap()`, `startAt()` and `lenAt()`.
5. The planner `suggestPlan()` / `suggestPlanCore()` places each part's rehearsals into planned days. It is a seeded greedy placement with randomized retries, scored by `planScore()`. Hard rules include the work-type order vocal → choreo → acting within a part, a person never in two rooms at once (doubles), every member of a part attending at least one of its rehearsals, frozen days kept as they are, and groups of parts rehearsed together. Allocation is per part and per work type (`workSplit`, `allocT`), in rehearsals or hours.
6. Separate orchestra planner (`suggestOrch`, run many times by `suggestOrchBest`): only on the orchestra's weekdays, only in its rehearsal period (`reg`, never runs or performances), fewest players missing first and the order of the show last, the cost of moving a rehearsal, publishing, and `.ics` export for Google Calendar (`buildICS`).

Roles and permissions are derived from positions: `isProducer()`, Chief of Section (may edit only their own sections), instructors (may edit events they teach, `canUsePlan`). The menu in `menu()` depends on role.
