# worker-cms-plugin-event-action

Event Actions plugin for the Workers CMS — a companion to
[cms-plugin-events](../cms-plugin-events). It adds **repeat actions** over the
events plugin's guest data: each action

1. **selects guests** — a single guest list, or every list of an event,
   narrowed by filters on guest attributes (`status`, `email`,
   `organization`, `checked_in`, …) and guest custom inputs
   (`rsvp_custom_*` keys captured by the RSVP form). Filters can be dynamic:
   the `date (MM-DD) within next N days` operator matches recurring dates
   relative to the run date (e.g. field `rsvp_custom_birthday`, value `7` on a
   weekly Monday schedule → this week's birthdays, year wrap-around and Feb 29
   handled), and any filter value may contain Liquid (`{{ date }}`, `{{ now }}`)
   rendered when the action runs. Rules combine with AND or OR (per-action
   "combine rules with" setting), and `is one of` / `is none of` match a
   comma-separated set of values on a single field;
2. **composes a text file** from a LiquidJS template you edit in the admin UI
   (context: `guests`, `event`, `list`, `count`, `now`, `date`; each guest
   exposes `name`, `last_name`, `email`, `phone`, `organization`, `job_title`,
   `status`, `plus_guests`, `checked_in`, `custom.*`, `list_name`, …);
3. **delivers the file** to a webhook (HTTP POST, file as `text/plain` body
   with `content-disposition` / `x-file-name` headers) or by email (Cloudflare
   Email Service, file attached as `.txt`).

Actions run manually ("Run now"), and repeat on a schedule (every 5/15/30
minutes, hourly, daily or weekly at a UTC time) evaluated by the cron trigger.
Each action keeps its last 20 runs as a visible history.

## Guest details are personal data

A CMS that masks contact details sends plugins `***` for names, emails and phones,
and for an action's own email settings. This plugin asks for the real values with
`reveal:event_action` and `reveal:guest`. An administrator approves both under
**Plugins → Page types**. Until then, and for users without the CMS permission
`pii:reveal`, nothing is previewed or sent.

A scheduled run has no signed-in user to check, so:

- only someone with `pii:reveal` can create or change an action;
- saving seals the audience, filters, template and destination with the tenant's
  `SIGN_KEY` (or its secret). A scheduled run without a matching seal sends nothing.
  This stops someone redirecting guest details by editing the page in the CMS itself.

Save an action again when its schedule is stopped: once after upgrading to this
version, after its page was edited in the CMS, and after the key changed.

## Architecture

Same two-way wiring as the events plugin:

- **Host → plugin**: the host CMS proxies `/admin/plugins/event-actions/<rest>`
  to this Worker's `/__plugin/admin/<rest>` with `x-cms-signature` +
  `x-cms-user`; admin pages are client-rendered Liquid views wrapped in the
  host admin chrome.
- **Plugin → host**: reads events / guest lists / guests and stores its own
  `event_action` pages through the host Plugin API (`{CMS_URL}/__cms/*`).
  `event`, `mail_list` and `guest` are declared as `readTypes` — they are owned
  by the events plugin.

## Setup

1. Install and deploy:

   ```sh
   npm install
   npx wrangler secret put PLUGIN_SECRET   # this plugin's secret from the CMS admin
   npm run deploy
   ```

2. Register the deployed HTTPS Worker URL under **Admin → Plugins → Register
   plugin**, then approve the declared `event`, `mail_list`, and `guest` read
   scopes. The manifest is `trusted-ui` + `autoTenant`; CMS Connect enrolls the
   Worker through its tenant endpoint and keeps this plugin's dedicated secret
   in `TENANTS` KV. The `CMS_URL` + `PLUGIN_SECRET` variables remain a
   single-tenant/local fallback.

3. Optional — email delivery: onboard a sender domain
   (`npx wrangler email sending enable <domain>`), then uncomment the
   `[[send_email]]` binding and `EMAIL_FROM` in `wrangler.toml`.

### Service token

The schedule runs with no signed-in user. The manifest requires `scoped-service-identity`,
so the CMS refuses every write that has neither a proven user nor a service token.
Issue one grant for each CMS (job `scheduled-actions`), as described in `docs/plugin-service-grants.md`
of the CMS:

- `actions`: `page-read`, `page-update`
- `types` and `wholeTypes`: `event_action`, `guest`
- `reveal`: `event_action`, `guest`
- `destination`: where the scheduled actions send guest details (webhooks and email)

Keep the token with the CMS it belongs to:

- A CMS enrolled in `TENANTS`: add `SERVICE_TOKEN_ACTIONS` to `vars` in the KV record
  `tenant:<CMS origin>`, and leave the rest of the record as it is.
- A single CMS set with `CMS_URL`: `wrangler secret put SERVICE_TOKEN_ACTIONS`. The Worker never
  uses this secret for a CMS in `TENANTS`.

Without the token nothing scheduled is sent, and the Worker log names `SERVICE_TOKEN_ACTIONS`. Install the grant, the
token and this version of the plugin together: the CMS takes the token only once it
has seen this manifest, and refuses unproven writes from then on. It then also checks
the CMS role of signed-in users: saving or running an action needs
`content:write`.

Local dev: run both `wrangler dev`s; copy `.dev.vars.example` to `.dev.vars`
and make sure `PLUGIN_SECRET` matches the host's (a mismatch 403s every call).

## Development

```sh
npm run typecheck
npm test
```

Tests drive the plugin Worker directly with a stubbed `fetch` standing in for
the host `/__cms/*` API and the outbound webhook — no host required.

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8800, cron socket on 127.0.0.1:8801
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`PLUGIN_SECRET` (if using single-tenant fallback) and any email/webhook credentials) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8800` (and add `localhost:8800=host.docker.internal:8800`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record.** If this plugin was previously enrolled on Cloudflare, copy its record with workerd stopped (or re-enroll from the CMS):

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/event-action
   EnvironmentFile=/var/www/worker-cms-plugins/event-action/.env
   Environment=CRON_SECONDS=60
   ExecStart=/var/www/worker-cms-plugins/event-action/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **Repeat actions**: set `CRON_SECONDS=300` (or `60`) for `scripts/workerd.sh` to fire the cron socket.
- **No `send_email` binding** off Cloudflare.
- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
