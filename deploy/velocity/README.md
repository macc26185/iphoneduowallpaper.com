# Deploying to Cloudways Velocity

Velocity is Cloudways' managed Node.js product (NGINX + PM2, pre-configured). It replaces
everything in [`../vps/`](../vps/) — the systemd unit, the nginx vhost, certbot, the
`/__deploy` hook and the release symlink are all handled by the platform. Keep that
directory for rollback to a plain VPS; do not install any of it on Velocity.

**Velocity is not the same product as a Cloudways "Flexible" server.** Flexible is the
PHP/MariaDB stack and has no Node runtime, no root, and cannot be converted — Cloudways
documents no upgrade path. A Velocity app needs a Velocity *server*, activated separately
in the Cloudways console, which is a new paid plan.

## Pick the plan by build memory, not traffic

The production build renders ~700 static pages. It needs more than 1 GB and is the single
biggest resource the site consumes; serving the built site is cheap by comparison.

| Plan | Price | RAM | vCPU | Verdict |
| --- | --- | --- | --- | --- |
| Starter | $20/mo | 2 GB | 2 | Minimum. Cap the heap (below) or the build can be OOM-killed. |
| Professional | $30/mo | 4 GB | 2 | Comfortable; what to choose if the build ever gets killed on Starter. |

Velocity does not document a separate build container, so assume the build runs with the
plan's RAM and competes with the running app. Unlike a plain VPS you cannot add swap, so
there is no safety net under the build — this is the main reason to prefer 4 GB.

## App settings

Set these on the app in the Cloudways console (or via the Cloudways MCP's
`velocity_build_config_update`). Velocity auto-detects a **Next.js SSR** preset from
`package.json`; confirm it picked SSR and not CSR before the first deploy.

| Setting | Value |
| --- | --- |
| Node.js version | **24** (matches [`../../.node-version`](../../.node-version)) |
| Package manager | npm |
| Install command | `npm ci --include=dev` |
| Build command | `npm run build:velocity` |
| Start command | `npm start` |
| Port | `3000` (`next start` honours `PORT` if Velocity sets its own) |

`--include=dev` is not optional. The build needs `tailwindcss`, `@tailwindcss/postcss`
and `typescript`, which are all devDependencies. If the console will not let you edit the
install command, force it with an environment variable instead: `NPM_CONFIG_PRODUCTION=false`.

`npm run build:velocity` is `next build --webpack`. Webpack is the build this site has
always shipped with; Turbopack is the Next 16 default but has never been used for a
production release here, so do not switch as part of a migration.

Never run `npm run deploy` on this app — that is the Cloudflare Workers publish path and
would push the site to a different host entirely.

## Environment variables

All ten come from the handover's assembled `env.local.new`. Mark the four secrets private.

| Variable | Needed at build | Needed at runtime | Private |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SITE_URL` | **yes** | yes | no |
| `NEXT_PUBLIC_R2_PUBLIC_URL` | **yes** | yes | no |
| `NEXT_PUBLIC_SUPABASE_URL` | **yes** | yes | no |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | **yes** | yes | no |
| `R2_BUCKET` | no | yes | no |
| `R2_ACCOUNT_ID` | no | yes | yes |
| `R2_ACCESS_KEY_ID` | no | yes | yes |
| `R2_SECRET_ACCESS_KEY` | no | yes | yes |
| `SUPABASE_SECRET_KEY` | no | yes | yes |
| `IP_HASH_SALT` | no | yes | yes |

Leave `NEXT_PUBLIC_PUBLIC_MODE` and `NEXT_PUBLIC_VARIANTS_MODE` **unset**. Those switch on
the Cloudflare Workers static-snapshot mode and have no meaning on a Node host.

Add `NODE_OPTIONS=--max-old-space-size=1536` on a 2 GB plan. Without it Node sizes its heap
against the whole box and the page render can be killed rather than garbage-collected.

### The build-time half of that table matters more than it looks

`NEXT_PUBLIC_*` values are inlined into the bundle when the app is built, and two of them do
more than that:

- [`next.config.ts`](../../next.config.ts) queries Supabase **during the build** to confirm a
  renamed wallpaper or category exists before publishing its redirect. On failure it only
  logs `Skipping unverified … rename redirects` and carries on, so missing Supabase values
  silently ship a site with no rename redirects — recoverable, but invisible.
- `NEXT_PUBLIC_SITE_URL` decides every canonical URL and every `sitemap.xml` entry. If it is
  absent at build time, [`src/lib/env.ts`](../../src/lib/env.ts) falls back to the correct
  production origin, so this fails safe — but only for this one domain.

Cloudways does not document whether its environment variables are exposed to the build step
as well as the runtime. **Verify it on the first deploy** rather than assuming: the CI check
in [`../../.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) fails if
`sitemap.xml` comes back without the production origin, which is the symptom of build-time
variables not being injected. If they are not, set the four public values in the build
command itself.

## First deploy

1. Activate a Velocity plan (above) in the buyer's Cloudways account. This creates a new
   paid server; the Flexible server is not usable and should be destroyed so it stops billing.
2. Link the GitHub account that can see `iphoneduowallpaper.com`, then create the app from
   that repo on branch `main`. Auto-deploy on push is the platform default.
3. Confirm the detected preset is Next.js **SSR**, then set everything in *App settings* above.
4. Add the ten environment variables, then deploy and read the build log to the end. A green
   "deployed" with a failed build step means PM2 is still serving the previous release.
5. Test the Velocity app on **its own Cloudways URL**, before any DNS change:

   ```
   curl -fsS https://<app>.cloudwaysapps.com/api/health
   ```

   `/api/health` touches neither Supabase nor R2, so it cannot stand alone. Also check a
   wallpaper page, a category, search, a download, `sitemap.xml` and `/admin/login`.
6. Set the repository variable `VELOCITY_APP_URL` to that same app URL so CI verifies the
   right origin. Only point it at the public domain after step 7.

## Domain and TLS

Velocity maps domains and issues SSL itself, and bundles its own Cloudflare Enterprise CDN.
The buyer's own Cloudflare zone still has to host `images.iphoneduowallpaper.com` for the R2
bucket, so the zone does not go away — only the apex and `www` records change.

Two Cloudflare layers in series is the thing to get right. Take the record Velocity asks for
in its domain-mapping screen and, unless Cloudways' own guidance says otherwise, set the apex
and `www` to **DNS only** (grey cloud) so Velocity's bundled CDN terminates TLS. Proxying the
buyer's zone in front as well, while the old zone used Full (strict) against a VPS
certificate, is where redirect loops and certificate mismatches come from. Leave the
`images` record exactly as it is — it is proxied and belongs to R2, not to the app.

This is the one step in the migration with no documented answer; confirm it against the
Cloudways console before the cutover rather than during it.

## Rollback

Nothing public changes until the apex moves, so an unfinished Velocity app is harmless —
keep serving from the existing origin and try again. After the cutover, revert the apex and
`www` records; the old origin, the old zone and the R2 bucket are all still intact. Velocity
also keeps earlier deployments, so a bad release can be rolled back in the console without
touching DNS.
