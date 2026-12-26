// tests/helpers/everyoneWrites.js
//
/**
 * What the grant routes do with the grantee "Everyone (all staff)" (E1a), and
 * with a grant id that belongs to the other channel type, as
 * ONE list of tests for both channels and both kinds of database:
 * tests/mailboxS0.test.js (mailboxes, fake), tests/phoneSPH.routes.test.js
 * (phone lines, fake) and tests/channelEveryone.mysql.test.js (both, MySQL).
 *
 * The host gives:
 *   noun     'mailbox' | 'phone line'; url(id) the grants URL
 *   call     (method, url, {t, elev, body}) → {status, json}
 *   t        (user) → a staff JWT; su() / elev() the superuser's two tokens
 *   setup    async () → {id, manager, reader, nobody}: a channel, a holder of
 *            can_manage on it, a can_read holder, and a person with no grant
 *   rows     async () → the channel_grants rows
 *   alien    async (id) → the id of a new grant (user 77, can_read) on the OTHER
 *            channel type, on the channel with this same number; alienRow(gid) → that row
 *   audits   async () → admin_audit_log's grant_* rows' details, oldest first
 */
'use strict';

const ALL = 'Everyone (all staff)';

module.exports = function everyoneWrites({ noun, url, call, t, su, elev, setup, rows, alien, alienRow, audits }) {
  describe(`the grantee Everyone on a ${noun}`, () => {
    let c;
    const post = (body, as = { t: su(), elev: elev() }) => call('POST', url(c.id), { ...as, body });
    const patch = (gid, body, as = { t: su(), elev: elev() }) => call('PATCH', `${url(c.id)}/${gid}`, { ...as, body });
    const everyoneRows = async () => (await rows()).filter((r) => Number(r.user) < 0);
    beforeEach(async () => { c = await setup(); });

    test('create, change, remove: one row under the reserved id; answers and audit name it in words', async () => {
      let r = await post({ everyone: true, can_read: true, can_send: false });
      expect(r.status).toBe(201);
      const gid = r.json.grant.id;
      expect(r.json.grant).toMatchObject({ everyone: true, user: null, username: null, user_name: ALL, can_read: true, can_send: false, can_manage: false, granted_by: 6 });
      expect(await everyoneRows()).toEqual([expect.objectContaining({ id: gid, user: -1, channel_id: c.id, can_read: 1, can_send: 0, can_manage: 0 })]);

      r = await call('GET', url(c.id), { t: su() });
      expect(r.json.grants.filter((g) => g.everyone).map((g) => [g.id, g.user, g.user_name])).toEqual([[gid, null, ALL]]);
      expect(r.json.grants.filter((g) => !g.everyone).map((g) => g.user).sort()).toEqual([c.manager, c.reader].sort());
      expect(r.json.grants.some((g) => 'everyone' in g && g.everyone !== true)).toBe(false);

      r = await patch(gid, { can_send: true });
      expect([r.status, r.json.grant.everyone, r.json.grant.can_read, r.json.grant.can_send]).toEqual([200, true, true, true]);
      r = await call('DELETE', `${url(c.id)}/${gid}`, { t: su(), elev: elev() });
      expect(r.status).toBe(200);
      expect(await everyoneRows()).toEqual([]);
      expect((await rows()).length).toBe(2); // the two people keep theirs

      const log = (await audits()).filter((a) => a.grant_id === gid);
      expect(log.map((a) => [a.action, a.user])).toEqual([['grant_create', ALL], ['grant_update', ALL], ['grant_delete', ALL]]);
      expect(log[1]).toMatchObject({ from: { can_send: false }, to: { can_send: true } });
    });

    test('Manage is refused, on create and on change; so is an empty grant', async () => {
      for (const body of [{ can_manage: true }, { can_read: true, can_send: true, can_manage: true }]) {
        const r = await post({ everyone: true, ...body });
        expect([r.status, r.json.message]).toEqual([400, `${ALL} cannot be given Manage — Manage is given by name`]);
      }
      for (const body of [{}, { can_read: false, can_send: false }]) {
        const r = await post({ everyone: true, ...body });
        expect([r.status, r.json.message]).toEqual([400, 'a grant needs at least one of can_read, can_send']);
      }
      expect(await everyoneRows()).toEqual([]);

      const gid = (await post({ everyone: true, can_read: true, can_manage: false })).json.grant.id;
      let r = await patch(gid, { can_manage: true });
      expect([r.status, r.json.message]).toEqual([400, `${ALL} cannot be given Manage — Manage is given by name`]);
      r = await patch(gid, { can_read: false });
      expect([r.status, r.json.message]).toEqual([400, 'a grant must keep at least one of can_read, can_send — DELETE it instead']);
      for (const body of [{ user: c.nobody }, { everyone: true }, { everyone: false, can_send: true }]) {
        expect((await patch(gid, body)).status).toBe(400);
      }
      expect(await everyoneRows()).toEqual([expect.objectContaining({ can_read: 1, can_send: 0, can_manage: 0 })]);
      // and a person is still given Manage as before
      expect((await post({ user: c.nobody, can_manage: true })).status).toBe(201);
    });

    test('only everyone: true, on its own, means all staff; the reserved id is not accepted as a user', async () => {
      for (const everyone of [false, null, 1, 'true', 'yes', [true], {}, -1]) {
        const r = await post({ everyone, can_read: true });
        expect([everyone, r.status, r.json.message]).toEqual([everyone, 400, 'everyone must be true, or left out']);
      }
      for (const user of [c.nobody, -1, null]) {
        const r = await post({ everyone: true, user, can_read: true });
        expect([user, r.status, r.json.message]).toEqual([user, 400, 'send either user or everyone, not both']);
      }
      for (const user of [-1, '-1', ' -1 ', [-1], ['-1'], -2, 128, '128', 1.5, null, '', {}, true]) {
        const r = await post({ user, can_read: true });
        expect([user, r.status, r.json.message]).toEqual([user, 400, 'user must be a user id']);
      }
      expect((await post({ can_read: true })).json.message).toBe('user is required');
      expect((await rows()).length).toBe(2);
    });

    test('a second one is a 409 that says who; a person can hold a grant beside it', async () => {
      expect((await post({ everyone: true, can_read: true })).status).toBe(201);
      const r = await post({ everyone: true, can_send: true });
      expect([r.status, r.json.message]).toEqual([409, `${ALL} already has a grant on this ${noun} — edit it instead`]);
      expect((await post({ user: c.nobody, can_read: true })).status).toBe(201);
      expect(await everyoneRows()).toEqual([expect.objectContaining({ can_read: 1, can_send: 0 })]);
    });

    test('a grant id of the other channel type, on a channel with the same number: 404, nothing changed', async () => {
      const gid = await alien(c.id);
      const [there, here] = [await alienRow(gid), await rows()];
      expect([Number(there.channel_id), Number(there.can_read), Number(there.can_send)]).toEqual([c.id, 1, 0]);
      for (const as of [{ t: su(), elev: elev() }, { t: t(c.manager) }]) {
        for (const r of [await patch(gid, { can_send: true }, as), await call('DELETE', `${url(c.id)}/${gid}`, as)]) {
          expect([r.status, r.json.message]).toEqual([404, `Grant not found on this ${noun}`]);
        }
      }
      expect([await alienRow(gid), await rows()]).toEqual([there, here]);
    });

    test('who may write it: a holder of Manage and a superuser with step-up; nobody through Everyone', async () => {
      const body = { everyone: true, can_read: true };
      expect((await post(body, { t: su() })).status).toBe(401);
      expect((await post(body, { t: t(c.reader) })).status).toBe(403);
      expect((await post(body, { t: t(c.nobody) })).status).toBe(404);
      expect(await everyoneRows()).toEqual([]);
      const r = await post(body, { t: t(c.manager) });
      expect([r.status, r.json.grant.granted_by]).toEqual([201, c.manager]);
      // now the person without a grant can see the channel, and still change nothing on it
      expect((await patch(r.json.grant.id, { can_send: true }, { t: t(c.nobody) })).status).toBe(403);
      expect((await call('GET', url(c.id), { t: t(c.nobody) })).status).toBe(403);
      expect((await call('DELETE', `${url(c.id)}/${r.json.grant.id}`, { t: t(c.nobody) })).status).toBe(403);
      expect(await everyoneRows()).toHaveLength(1);
    });
  });
};
