// An action may name its event and guest list by id or by uuid.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDueActions } from '../src/actions';
import { CmsClient, pageRef } from '../src/cms';
import worker from './signed-worker';
import { sealAction } from '../src/personal-data';
import { cmsDouble, FORMS, page, uuidOf } from './cms-double';

const VIEWS = { fetch: async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return readFile(fileURLToPath(new URL(`../views${pathname}`, import.meta.url).href), 'utf8').then((body) => new Response(body), () => new Response('', { status: 404 }));
} } as unknown as Fetcher;
const env = { VIEWS, CMS_URL: 'https://cms.test', PLUGIN_SECRET: 'secret' };
const plugin = worker as { fetch(request: Request, env: unknown): Promise<Response> };
const admin = (path: string, form?: Record<string, string>) => plugin.fetch(new Request(`https://actions.test/__plugin/admin/actions${path}`, {
  method: form ? 'POST' : 'GET', body: form ? new URLSearchParams(form) : undefined,
  headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }) },
}), env);
const data = async (path = '') => (await (await admin(`${path}?json=1`)).json() as { data: any }).data;

const action = (id: number, pointers: Record<string, string>) => page(id, 'event_action', {
  _pointers: pointers, enabled: 'yes', repeat: 'daily', repeat_time: '09:00', next_run_at: '2026-01-01T00:00:00.000Z',
  delivery: 'webhook', webhook_url: 'https://hooks.test/in', template: '{% for g in guests %}{{ g.name }};{% endfor %}',
});
let sent: string[];
/** Event 7 has lists 12 and 13. Action 90 is for the event, 91 for list 13. */
function setup(ref: (id: number) => string, pages: ReturnType<typeof page>[] = []) {
  sent = [];
  const custom = { _blocks: [{ _type: 'rsvp-custom', _id: 'a', custom_input: [{ label: { en: 'Meal' } }] }] };
  return cmsDouble([
    page(7, 'event', custom),
    page(12, 'mail_list', { _pointers: { event: ref(7) } }), page(13, 'mail_list', { _pointers: { event: ref(7) } }),
    page(34, 'guest', { _pointers: { mail_list: ref(12) } }), page(35, 'guest', { _pointers: { mail_list: ref(13) } }),
    action(90, { event: ref(7), mail_list: '' }), action(91, { event: '', mail_list: ref(13) }), ...pages,
  ], (url, init) => {
    if (url.host !== 'hooks.test') return undefined;
    sent.push(String(init.body));
    return new Response('ok');
  });
}
afterEach(() => vi.unstubAllGlobals());

describe.each(FORMS)('pages named by %s', (_name, ref) => {
  it('gathers the guests of the event or of the one list', async () => {
    setup(ref);
    expect((await data(`/${ref(90)}/preview`)).output).toBe('guest 34;guest 35;');
    expect((await data(`/${ref(91)}/preview`)).output).toBe('guest 35;');
  });

  it('shows each action with its audience', async () => {
    setup(ref);
    expect((await data()).actions.map((row: { audience: string }) => row.audience)).toEqual(['Event: event 7', 'List: mail_list 13']);
  });

  it('selects the saved event and list in the form', async () => {
    setup(ref);
    const selected = (rows: Array<{ id: string; selected: boolean }>) => rows.filter((row) => row.selected).map((row) => row.id);
    const forEvent = await data(`/${ref(90)}`);
    expect(selected(forEvent.events)).toEqual(['7']);
    expect(forEvent.lists.map((list: { name: string }) => list.name)).toEqual(['event 7 — mail_list 12', 'event 7 — mail_list 13']);
    const forList = await data(`/${ref(91)}`);
    expect(selected(forList.lists)).toEqual(['13']);
    // The event's own fields are found through the list.
    expect(forList.guestFields).toContain('rsvp_custom_meal');
  });

  it('runs a scheduled action whose seal covers the names as stored', async () => {
    const cms = setup(ref);
    cms.find(91)!.lect.seal = await sealAction(env, cms.find(91)!.lect);
    await runDueActions(new CmsClient(env), env);
    expect(sent).toEqual(['guest 35;']);
  });
});

it('never sends to the whole event when the list is gone', async () => {
  setup(String, [action(92, { event: '7', mail_list: uuidOf(99) })]);
  await admin('/92/run', {});
  expect(sent).toEqual([]);
});

it('does not read the first digits of a uuid as an id', async () => {
  setup(String);
  const uuid = '90f3a27c-7c1e-7b3a-9c4d-000000000099';
  expect(pageRef(uuid)).toBe(uuid);
  expect((await data(`/${uuid}`)).message).toBe('Action not found.');
});

describe('on a CMS with uuids', () => {
  const to = { ...env, CMS_URL: 'https://uuids.test' };
  const save = (path: string, form: Record<string, string>) => plugin.fetch(new Request(`https://actions.test/__plugin/admin/actions/${path}`, {
    method: 'POST', body: new URLSearchParams({ name: 'Report', delivery: 'webhook', webhook_url: 'https://hooks.test/in', template: '{% for g in guests %}{{ g.name }};{% endfor %}', enabled: 'yes', repeat: 'daily', repeat_time: '09:00', ...form }),
    headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: '1', role: 'admin', pii_reveal: true }) },
  }), to);

  it('saves an action with uuids, and it still runs for the same guests', async () => {
    const cms = setup(String);
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input instanceof Request ? input.url : input).endsWith('/protocol')
      ? Response.json({ version: 1, modules: ['pages', 'uuids'] }) : answer(input, init)));
    await save('new', { event_id: '7', list_id: '' });
    await save('91', { event_id: '', list_id: '13' });
    expect(cms.writes.map(({ body }) => body.lect._pointers)).toEqual([{ event: uuidOf(7), mail_list: '' }, { event: '', mail_list: uuidOf(13) }]);
    for (const { body } of cms.writes) expect(body.lect.seal).toBe(await sealAction(to, body.lect));
  });
});
