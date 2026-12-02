# Rehearsal Planner

A Cloudflare Worker with static assets.

- `public/` is the website: `index.html` and the icons.
- `src/worker.js` serves `/api/*`, the shared store. It is one Durable Object with SQLite storage, declared in `wrangler.jsonc`, so there is no database to create or bind. Everyone sees the same productions, people and plans.
- `wrangler.jsonc` ties it together. The `name` must match the Worker's name in the Cloudflare dashboard.

Deploy: `npx wrangler deploy` (Cloudflare's Git integration runs this on every push to `main`).
