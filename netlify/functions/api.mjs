import { getStore } from '@netlify/blobs';
import TASKS from './tasks.js';

export const config = { path: '/api' };

class Oops extends Error {}
const db = () => getStore({ name: 'hunt', consistency: 'strong' });
const idFor = name => Buffer.from(name.toLowerCase()).toString('base64url');

async function teams() {
  const { blobs } = await db().list({ prefix: 'teams/' });
  return (await Promise.all(blobs.map(b => db().get(b.key, { type: 'json' })))).filter(Boolean);
}
// Safe update: retries if someone else saved the same team at the same moment
async function update(id, change) {
  for (let i = 0; i < 5; i++) {
    const found = await db().getWithMetadata('teams/' + id, { type: 'json' });
    if (!found) throw new Oops('Team not found');
    await change(found.data);
    const res = await db().setJSON('teams/' + id, found.data, { onlyIfMatch: found.etag });
    if (res.modified) return;
  }
  throw new Oops('Busy, please try again');
}
function checkHost(p) {
  const real = process.env.HOST_PASSWORD;
  if (!real) throw new Oops('Set HOST_PASSWORD in Netlify, then redeploy');
  if (p !== real) throw new Oops('Wrong password');
}

const actions = {
  async join([name]) {
    name = String(name || '').trim().slice(0, 30);
    if (!name) throw new Oops('Enter a team name');
    const id = idFor(name), code = String(Math.floor(1000 + Math.random() * 9000));
    const res = await db().setJSON('teams/' + id, { id, name, code, tasks: {} }, { onlyIfNew: true });
    if (!res.modified) throw new Oops('That name is taken. To get back in, use your team code.');
    return { id, code };
  },
  async rejoin([name, code]) {
    const t = await db().get('teams/' + idFor(String(name).trim()), { type: 'json' });
    if (!t || t.code !== String(code).trim()) throw new Oops('Name and code do not match');
    return { id: t.id, code: t.code };
  },
  async getState([teamId]) {
    const all = await teams();
    const board = all.map(t => {
      const done = Object.entries(t.tasks).filter(([, e]) => e.status === 'approved');
      return { name: t.name, done: done.length,
        score: done.reduce((s, [n]) => s + (TASKS[n - 1]?.points || 0), 0),
        last: Math.max(0, ...done.map(([, e]) => e.time)) };
    }).sort((a, b) => b.score - a.score || a.last - b.last);
    let me = null;
    const t = all.find(x => x.id === teamId);
    if (t) {
      const status = TASKS.map((_, i) => t.tasks[i + 1]?.status || 'todo');
      const next = status.findIndex(s => s === 'todo' || s === 'rejected');
      me = { name: t.name, code: t.code, status,
        current: next < 0 ? null : { num: next + 1, ...TASKS[next], retry: status[next] === 'rejected' } };
    }
    return { title: 'Scavenger Hunt', board, me, total: TASKS.length };
  },
  async submitPhoto([teamId, num, base64, code]) {
    if (!base64 || base64.length > 5e6) throw new Oops('Photo is missing or too large');
    if (!TASKS[num - 1]) throw new Oops('Unknown task');
    const photo = `photos/${teamId}/${num}-${Date.now()}`;
    await update(teamId, async t => {
      if (t.code !== code) throw new Oops('Please rejoin your team');
      const s = t.tasks[num]?.status;
      if (s === 'pending' || s === 'approved') throw new Oops('That task has already been sent');
      await db().set(photo, base64);
      t.tasks[num] = { status: 'pending', photo, time: Date.now() };
    });
  },
  async hostList([password]) {
    checkHost(password);
    return (await teams()).flatMap(t => Object.entries(t.tasks).map(([n, e]) => ({
      id: `${t.id}:${n}:${e.time}`, team: t.name, num: Number(n), task: TASKS[n - 1]?.text || '', status: e.status, time: e.time })));
  },
  async hostPhoto([password, entryId]) {
    checkHost(password);
    const [id, n] = String(entryId).split(':');
    const t = await db().get('teams/' + id, { type: 'json' });
    const data = t?.tasks[n] && await db().get(t.tasks[n].photo);
    if (!data) throw new Oops('Photo not found');
    return 'data:image/jpeg;base64,' + data;
  },
  async hostDecide([password, entryId, approve]) {
    checkHost(password);
    const [id, n, time] = String(entryId).split(':');
    await update(id, t => {
      if (String(t.tasks[n]?.time) !== time) throw new Oops('The team has sent a newer photo');
      t.tasks[n].status = approve ? 'approved' : 'rejected';
    });
  }
};

export default async req => {
  try {
    const { fn, args } = await req.json();
    if (!Object.hasOwn(actions, fn)) throw new Oops('Unknown request');
    return Response.json({ result: (await actions[fn](args)) ?? null });
  } catch (e) {
    if (!(e instanceof Oops)) console.error(e);
    return Response.json({ error: e instanceof Oops ? e.message : 'Something went wrong, try again' });
  }
};
