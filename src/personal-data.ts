// Real guest details: when the CMS hides them, and who may have them sent.
//
// The CMS sends *** in place of names, emails and phones until an administrator
// approves `reveal:<type>`, and for any signed-in user without `pii:reveal`.
//
// A scheduled run has no user for the CMS to check. So what it sends, about whom
// and where to is sealed when someone who may see personal data saves the action,
// and a scheduled run needs that seal. It covers edits made outside this plugin
// too, such as in the CMS's own page editor.

import { attr, pointer, type CmsPage } from './cms';
import { parseFilterMode, parseFilters } from './actions';

const SHOW = 'An administrator can approve it under Plugins → Page types, and you need permission to reveal personal data.';
export const HIDDEN_ACTION = `The CMS hides this action’s email settings from the Event Actions plugin. ${SHOW}`;
export const HIDDEN_GUESTS = `Nothing was sent: the CMS hides guest names and emails from the Event Actions plugin. ${SHOW}`;
export const CANNOT_SAVE = 'Only someone with permission to reveal personal data can create or change an action, because it sends guest details.';
export const UNSEALED = 'Scheduled runs are stopped until this action is checked and saved again by someone with permission to reveal personal data.';

export const isHidden = (page: CmsPage): boolean =>
  [page.name, attr(page.lect, 'email'), attr(page.lect, 'phone'), attr(page.lect, 'email_to'), attr(page.lect, 'email_subject')].includes('***');

interface SealEnv { SIGN_KEY?: string; PLUGIN_SECRET?: string }

/** Signs the audience, template and destination in an action's lect. */
export async function sealAction(env: SealEnv, lect: Record<string, unknown>): Promise<string> {
  const secret = env.SIGN_KEY || env.PLUGIN_SECRET;
  if (!secret) throw new Error('The plugin has no key to seal actions with');
  const content = JSON.stringify(['event-action-seal-v1',
    pointer(lect, 'event'), pointer(lect, 'mail_list'), parseFilterMode(lect), parseFilters(lect),
    ...['delivery', 'webhook_url', 'email_to', 'email_subject', 'file_name', 'template'].map((key) => attr(lect, key)),
  ]);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(content));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function isSealed(env: SealEnv, action: CmsPage): Promise<boolean> {
  return attr(action.lect, 'seal') === await sealAction(env, action.lect);
}
