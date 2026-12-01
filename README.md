# Rehearsal Planner

One static page (`index.html`) plus a small shared store in `functions/api`.

## Shared store (Cloudflare D1)

Everyone sees the same productions, people and plans once a D1 database is bound to this Pages project:

1. Cloudflare dashboard → Storage & databases → D1 SQL database → Create database (any name, for example `rehearsal-planner`).
2. Workers & Pages → this project → Settings → Bindings → Add → D1 database. Variable name: `DB`. Choose the database. Save.
3. Deployments → redeploy the latest deployment.

The table is created automatically. Without the binding the page still works, but saves only in the visitor's own browser.
