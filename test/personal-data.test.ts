// The CMS sends *** for guest details until an administrator approves them, and
// for users who may not see personal data. Nothing is sent then, and nobody can
// use a scheduled run, which has no user, to get around it.
import { afterEach, expect, it, vi } from 'vitest';
import { runDueActions, type OutboundActionEmail } from '../src/actions';
import { CmsClient, type CmsPage } from '../src/cms';
import worker from './signed-worker';
import manifest from '../src/manifest.json';
import { sealAction } from '../src/personal-data';

const plugin = worker as { fetch(request: Request, env: unknown): Promise<Response> };
const NOW = new Date('2026-07-10T10:00:00.000Z');
const FORM = {
  name: 'Export', event_id: '', list_id: '77', enabled: 'yes', repeat: 'hourly', delivery: 'webhook', webhook_url: 'https://hooks.test/in',
  email_to: 'ops@example.com', email_subject: 'Guests', file_name: 'guests.txt', template: 'line 1\r\n{% for g in guests %}{{ g.name }} {{ g.email }}{% endfor %}',
};
const LECT = {
  _pointers: { event: '', mail_list: '77' }, enabled: 'yes', repeat: 'hourly', next_run_at: '2026-07-10T09:00:00.000Z', delivery: 'email', webhook_url: 'https://hooks.test/in',
  email_to: 'ops@example.com', email_subject: 'Guests', file_name: 'guests.txt', template: FORM.template, filter_mode: 'all', filter: [{}], run: [{}],
};
const sent: OutboundActionEmail[] = [];
const env = {
  CMS_URL: 'http://cms.test', PLUGIN_SECRET: 'secret', EMAIL_FROM: 'actions@example.com', EMAIL: { send: async (message: OutboundActionEmail) => { sent.push(message); } },
  VIEWS: { fetch: async () => new Response('{}') },
};
let writes: Array<{ method: string; body: any }>;
let calls: Headers[];
let hooks: string[];
let action: CmsPage;
function stub(lect: Record<string, unknown>, hide: { guests?: boolean; action?: boolean } = {}): void {
  sent.length = 0; writes = []; calls = []; hooks = [];
  const shown = (text: string, hidden?: boolean) => hidden ? '***' : text;
  action = { id: 900, page_type: 'event_action', name: shown('Export', hide.action), lect: hide.action ? { ...lect, email_to: '***', email_subject: '***' } : lect } as unknown as CmsPage;
  const pages = [action,
    { id: 77, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '' } } },
    { id: 1, page_type: 'guest', name: shown('Ada', hide.guests), lect: { email: shown('ada@example.com', hide.guests) } },
  ];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.hostname === 'hooks.test') { hooks.push(String(init.body)); return new Response('ok'); }
    calls.push(new Headers(init.headers));
    const method = init.method ?? 'GET';
    if (method !== 'GET') { writes.push({ method, body: JSON.parse(String(init.body)) }); return Response.json({ page: { ...action, id: 901 } }); }
    const id = Number(url.pathname.split('/')[3]);
    if (id) return Response.json({ page: pages.find((page) => page.id === id) });
    const found = pages.filter((page) => page.page_type === url.searchParams.get('page_type'));
    return Response.json({ pages: found, total: found.length });
  });
}
const user = (pii_reveal?: boolean, role = 'editor') => JSON.stringify({ id: 42, role, permissions: ['event-actions:write'], pii_reveal, acting_token: 'signed' });
const visit = (path: string, header: string, form?: Record<string, string>) => plugin.fetch(new Request(`https://plugin.test/__plugin/admin/actions/${path}`, {
  method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined, headers: { 'x-plugin-secret': 'secret', 'x-cms-user': header },
}), env);
const seal = async (lect: Record<string, unknown>) => ({ ...lect, seal: await sealAction(env, lect) });
const tick = (tenant = env) => runDueActions(new CmsClient(tenant), tenant, NOW);
const lastRun = () => writes.at(-1)!.body.lect.run[0] as { status: string; message: string };
afterEach(() => vi.unstubAllGlobals());

it('asks for its own settings and guests, and proves the user on every call', async () => {
  expect(manifest.capabilities).toEqual(['reveal:event_action', 'reveal:guest']);
  stub(await seal(LECT));
  await visit('900/preview', user(true));
  await visit('900', user(true));
  expect(calls.length).toBeGreaterThan(4);
  for (const headers of calls) expect(headers.get('x-acting-user-token')).toBe('signed');
  stub(await seal(LECT));
  await tick();
  for (const headers of calls) expect([...headers.keys()].filter((key) => key.startsWith('x-acting'))).toEqual([]);
});

it.each([
  ['its email settings', { action: true }, 'email'], ['guests', { guests: true }, 'email'], ['guests', { guests: true }, 'webhook'],
])('sends nothing while %s are hidden, and says so in the run history', async (_, hide, delivery) => {
  const lect = await seal({ ...LECT, delivery });
  stub(lect, hide);
  await tick();
  expect(lastRun()).toMatchObject({ status: 'error', message: expect.stringMatching(/the CMS hides/i) });
  stub(lect, hide);
  expect((await visit('900/run', user(true), {})).headers.get('location')).toContain('Run%20failed');
  expect([...sent, ...hooks]).toEqual([]);
  if (!('guests' in hide)) return;
  expect(await (await visit('900/preview', user(false))).json()).toMatchObject({ output: '', error: expect.stringContaining('the CMS hides') });
});

it('sends the real report on schedule once saved by someone who may see it, without logging the address', async () => {
  stub(LECT);
  expect((await visit('new', user(true), FORM)).status).toBe(302);
  const saved = { ...writes[0].body.lect, next_run_at: LECT.next_run_at };
  // The CMS stores the lect with its own blank rows.
  stub({ ...saved, run: [{}], filter: [{}] });
  await tick();
  expect(hooks).toEqual(['line 1\r\nAda ada@example.com']);

  stub(await seal(LECT));
  await tick();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: ['ops@example.com'], subject: 'Guests' });
  expect(lastRun()).toMatchObject({ status: 'ok', message: 'Delivered guests.txt by email' });
});

it.each([
  ['webhook_url', 'https://hooks.test/other'], ['email_to', 'mallory@example.com'], ['email_subject', '{{ count }}'], ['delivery', 'webhook'], ['template', '{{ guests | json }}'],
  ['file_name', 'x.txt'], ['filter_mode', 'any'], ['filter', [{ field: 'status', op: 'empty', value: '' }]], ['_pointers', { event: '5', mail_list: '' }], ['seal', ''],
])('stops scheduled runs when %s was changed outside the plugin', async (key, value) => {
  stub({ ...await seal(LECT), [key]: value });
  await tick();
  expect([...sent, ...hooks]).toEqual([]);
  expect(lastRun()).toMatchObject({ status: 'error', message: expect.stringContaining('saved again') });
});

it('does not accept a seal from another site', async () => {
  stub(await seal(LECT));
  await tick({ ...env, SIGN_KEY: 'another-site' } as typeof env);
  expect([...sent, ...hooks]).toEqual([]);
});

it('lets only people who may see personal data create or change an action', async () => {
  for (const role of ['editor', 'helper']) {
    stub(await seal(LECT));
    for (const path of ['new', '900']) {
      const response = await visit(path, user(false, role), { ...FORM, webhook_url: 'https://hooks.test/mine' });
      expect(await response.json()).toMatchObject({ canEdit: false, error: expect.stringContaining('permission to reveal personal data') });
    }
    expect(writes).toEqual([]);
  }
  // They can still switch one off.
  expect((await visit('900/toggle', user(false), {})).status).toBe(302);
  expect(writes).toHaveLength(1);
  // A CMS that does not say is one that hides nothing.
  expect((await visit('900', user(undefined), FORM)).status).toBe(302);
});

it('never saves over settings it was not shown', async () => {
  stub(await seal(LECT), { action: true });
  await visit('900', user(true), FORM);
  expect(writes).toEqual([]);
  expect(await (await visit('900', user(true))).json()).toMatchObject({ canEdit: false, notice: expect.stringContaining('The CMS hides') });
});

it('tells an editor when a schedule is stopped', async () => {
  stub(LECT);
  expect(await (await visit('900', user(true))).json()).toMatchObject({ canEdit: true, notice: expect.stringContaining('saved again') });
  stub(await seal(LECT));
  expect(await (await visit('900', user(true))).json()).toMatchObject({ canEdit: true, notice: '' });
});
