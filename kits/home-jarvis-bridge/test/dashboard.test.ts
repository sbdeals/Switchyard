import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const attack = '" onfocus="bad()"><img src=x onerror="bad()">&amp;';
const secret = 'dashboard-test-token';
const now = '2026-01-01T00:00:00Z';

// Inspect parsed elements and attributes as well as the visible text. A
// correctly escaped payload must survive as literal text, including &amp;.
function visibleText(node: DefaultTreeAdapterTypes.Node): string {
  if ('value' in node) return node.value;
  if ('attrs' in node) {
    expect(node.tagName).not.toMatch(/^(img|script)$/);
    expect(node.attrs.filter(a => a.name.startsWith('on'))).toEqual([]);
  }
  return 'childNodes' in node ? node.childNodes.map(visibleText).join('') : '';
}

const replies: Record<string, unknown> = {
  '/api/status': { aiMode: 'fallback', mqtt: 'simulated', ha: 'simulated', timeZone: 'UTC' },
  '/api/devices': { devices: [{
    id: attack, name: 'device' + attack, room: 'room' + attack, protocol: 'mqtt',
    state: 'on', type: 'light', lastUpdated: now,
  }] },
  '/api/routines': { routines: [{ id: attack, name: 'routine' + attack, cron: 'schedule' + attack, enabled: true }] },
  '/api/approvals': { approvals: [{ id: attack, summary: 'approval' + attack, command: 'command' + attack, createdAt: now }] },
  '/api/audit': { audit: [{ event: 'event' + attack, message: 'audit' + attack, timestamp: now }] },
  '/api/plex': { sessions: [{
    title: 'title' + attack, user: 'user' + attack, player: 'player' + attack, state: 'state' + attack,
  }] },
  '/api/command': { status: 'executed', message: 'repository' + attack },
};

class Element {
  value = '';
  textContent = '';
  innerHTML = '';
  hidden = true;
  open = false;
  dataset: { id?: string } = {};
  classList = { add() {}, remove() {} };
  addEventListener() {}
  contains() { return false; }
  reset() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  onsubmit!: (event: { preventDefault(): void }) => Promise<void>;
}

function dashboard() {
  const nodes: Record<string, Element> = {};
  const $ = (selector: string) => nodes[selector] ??= new Element();
  const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
  const fetch = vi.fn(async (path: string, _options: RequestInit) => Response.json(replies[path]));
  runInNewContext(script, {
    document: { querySelector: $, querySelectorAll: () => [], addEventListener() {}, body: {} },
    sessionStorage: storage, localStorage: storage, fetch, setInterval() {}, AbortSignal,
  });
  async function signIn(value: string) {
    $('#token').value = value;
    await $('#auth').onsubmit({ preventDefault() {} });
    expect($('#token').value).toBe('');
  }
  return { $, signIn, fetch, storage };
}

it('keeps sign-in credentials in memory and requests authenticated status without redirects', async () => {
  const { $, signIn, fetch, storage } = dashboard();
  await signIn('bad\nheader');
  expect(fetch).not.toHaveBeenCalled();
  await signIn(secret);
  expect($('main').hidden).toBe(false);
  expect(storage.removeItem).toHaveBeenCalledWith('switchyard.jarvis');
  expect(storage.setItem).not.toHaveBeenCalled();
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([path]) => path)).toContain('/api/status');
  for (const [path, options] of fetch.mock.calls) {
    expect(path).toMatch(/^\/api\//);
    expect(path).not.toContain(secret);
    expect(options).toMatchObject({
      mode: 'same-origin', redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer ' + secret },
    });
  }
});

it('renders hostile device, schedule, approval, audit, Plex and repository data as text', async () => {
  const { $, signIn } = dashboard();
  await signIn(secret);
  await vi.waitFor(() => expect($('#plex').innerHTML).toContain('title'));
  for (const [selector, fields] of Object.entries({
    '#devices': ['device', 'room'], '#routines': ['routine', 'schedule'],
    '#approvals': ['approval', 'command'], '#audit': ['event', 'audit'],
    '#plex': ['title', 'player', 'user', 'state'],
  })) {
    const text = visibleText(parseFragment($(selector).innerHTML));
    for (const field of fields) expect(text).toContain(field + attack);
  }
  $('#command').value = 'repo status';
  await $('#ask').onsubmit({ preventDefault() {} });
  await vi.waitFor(() => expect($('#response').textContent).toBe('repository' + attack));
  expect($('#response').innerHTML).toBe('');
});
