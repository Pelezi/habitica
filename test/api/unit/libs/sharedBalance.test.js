import { v4 as generateUUID } from 'uuid';
import { model as User } from '../../../../website/server/models/user';
import { model as Group } from '../../../../website/server/models/group';
import {
  syncSharedBalance,
  reviveWithSharedBalance,
  forgetDeletedMember,
} from '../../../../website/server/libs/sharedBalance';
import {
  reset as resetUser,
  rebirth as rebirthUser,
} from '../../../../website/server/libs/user';
import { authWithHeaders as authWithHeadersFactory } from '../../../../website/server/middlewares/auth';
import { generateReq } from '../../../helpers/api-unit.helper';

// Loads the user the way the auth middleware does: a fresh document, then the sync
async function load (user) {
  const loaded = await User.findById(user._id).exec();
  await syncSharedBalance(loaded);
  return loaded;
}

async function createTeam (leader) {
  const team = new Group({
    name: 'Casa',
    type: 'guild',
    privacy: 'private',
    leader: leader._id,
    purchased: { plan: { customerId: 'habitrpg', planId: 'group_monthly' } },
  });
  await team.save();
  return team;
}

async function createPlayer ({ gp = 0, gems = 0, guilds = [] } = {}) {
  const player = new User({
    stats: { gp },
    balance: gems / 4,
    guilds,
  });
  await player.save();
  return player;
}

function fakeRes (user) {
  return { locals: { user }, respond: sandbox.stub() };
}

describe('Shared Balance', () => {
  it('adds a member\'s own Gold and Gems to the Shared Balance when they join', async () => {
    const leaderId = generateUUID();
    const team = await createTeam({ _id: leaderId });
    const you = await createPlayer({ gp: 300, gems: 8, guilds: [team._id] });
    const wife = await createPlayer({ gp: 120, gems: 4, guilds: [team._id] });

    await load(you);
    const wifeLoaded = await load(wife);
    const youLoaded = await load(you);

    expect(wifeLoaded.stats.gp).to.equal(420);
    expect(wifeLoaded.balance * 4).to.equal(12);
    expect(youLoaded.stats.gp).to.equal(420);
    expect(youLoaded.balance * 4).to.equal(12);
  });

  context('with two members', () => {
    let team;
    let you;
    let wife;

    beforeEach(async () => {
      team = await createTeam({ _id: generateUUID() });
      you = await createPlayer({ gp: 300, gems: 8, guilds: [team._id] });
      wife = await createPlayer({ gp: 120, gems: 4, guilds: [team._id] });
      await load(you);
      await load(wife);
    });

    it('shows what one member spends and earns to the other', async () => {
      const youLoaded = await load(you);
      youLoaded.stats.gp -= 100; // bought gear
      youLoaded.balance -= 1; // spent 4 Gems
      await youLoaded.save();

      const wifeLoaded = await load(wife);
      wifeLoaded.stats.gp += 15; // completed a task
      await wifeLoaded.save();

      const youAgain = await load(you);
      expect(youAgain.stats.gp).to.equal(335);
      expect(youAgain.balance * 4).to.equal(8);
    });

    it('counts each member\'s quest Gold, written straight to the database', async () => {
      // what Group#finishQuest does for every participant
      await User.updateMany(
        { _id: { $in: [you._id, wife._id] } },
        { $inc: { 'stats.gp': 50 } },
      ).exec();

      await load(you);
      const wifeLoaded = await load(wife);
      expect(wifeLoaded.stats.gp).to.equal(520);
    });

    it('gives a leaving member their Share, and the last member everything left', async () => {
      // what Group#leave does to the leaving member
      await User.updateOne({ _id: wife._id }, { $pull: { guilds: team._id } }).exec();
      const wifeLoaded = await load(wife);
      expect(wifeLoaded.stats.gp).to.equal(210);
      expect(wifeLoaded.balance * 4).to.equal(6);

      const youLoaded = await load(you);
      expect(youLoaded.stats.gp).to.equal(210);
      expect(youLoaded.balance * 4).to.equal(6);

      await User.updateOne({ _id: you._id }, { $pull: { guilds: team._id } }).exec();
      const youAlone = await load(you);
      expect(youAlone.stats.gp).to.equal(210);
      expect(youAlone.balance * 4).to.equal(6);

      const wifeLater = await load(wife);
      expect(wifeLater.stats.gp).to.equal(210);
    });

    it('gives each member a Share when the Team\'s plan ends', async () => {
      await Group.updateOne({ _id: team._id }, { $unset: { 'purchased.plan.customerId': 1 } }).exec();

      const wifeLoaded = await load(wife);
      const youLoaded = await load(you);
      expect(wifeLoaded.stats.gp).to.equal(210);
      expect(youLoaded.stats.gp).to.equal(210);
    });

    it('gives the last member everything left when the Team is deleted', async () => {
      await User.updateOne({ _id: wife._id }, { $pull: { guilds: team._id } }).exec();
      await load(wife);
      // Group#leave deletes a private group when its last member leaves
      await User.updateOne({ _id: you._id }, { $pull: { guilds: team._id } }).exec();
      const teamDoc = await Group.findById(team._id).exec();
      await teamDoc.deleteOne();

      const youAlone = await load(you);
      expect(youAlone.stats.gp).to.equal(210);
    });

    it('counts quest Gold once when the app sends parallel requests', async () => {
      await User.updateOne({ _id: wife._id }, { $inc: { 'stats.gp': 30 } }).exec();

      const [first, second] = await Promise.all([
        User.findById(wife._id).exec(),
        User.findById(wife._id).exec(),
      ]);
      await Promise.all([syncSharedBalance(first), syncSharedBalance(second)]);

      const youLoaded = await load(you);
      expect(youLoaded.stats.gp).to.equal(450);
    });

    it('gives a leaving member their Share once when the app sends parallel requests', async () => {
      await User.updateOne({ _id: wife._id }, { $pull: { guilds: team._id } }).exec();

      const [first, second] = await Promise.all([
        User.findById(wife._id).exec(),
        User.findById(wife._id).exec(),
      ]);
      await Promise.all([syncSharedBalance(first), syncSharedBalance(second)]);

      const wifeLoaded = await load(wife);
      const youLoaded = await load(you);
      expect(wifeLoaded.stats.gp).to.equal(210);
      expect(youLoaded.stats.gp).to.equal(210);
    });

    it('stops counting a deleted account as a member, keeping its Share in the Team', async () => {
      await User.updateOne({ _id: wife._id }, { $pull: { guilds: team._id } }).exec();
      await forgetDeletedMember(wife._id);

      const youLoaded = await load(you);
      youLoaded.stats.hp = 0;
      reviveWithSharedBalance(youLoaded, { language: 'en' });
      expect(youLoaded.stats.gp).to.equal(0); // the only member left loses everything
    });

    it('costs a member who dies their Share of the Gold, not the Gems', async () => {
      const youLoaded = await load(you);
      youLoaded.stats.hp = 0;
      reviveWithSharedBalance(youLoaded, { language: 'en' });
      await youLoaded.save();

      const wifeLoaded = await load(wife);
      expect(wifeLoaded.stats.gp).to.equal(210);
      expect(wifeLoaded.balance * 4).to.equal(12);
    });

    it('leaves the Shared Gold alone on Reset', async () => {
      const youLoaded = await load(you);
      await resetUser(generateReq(), fakeRes(youLoaded), {});

      const wifeLoaded = await load(wife);
      expect(youLoaded.stats.gp).to.equal(420);
      expect(wifeLoaded.stats.gp).to.equal(420);
    });

    it('leaves the Shared Gold alone on Rebirth, but takes its Gem cost', async () => {
      const youLoaded = await load(you);
      youLoaded.stats.lvl = 20; // a paid rebirth costs 6 Gems
      await rebirthUser(generateReq(), fakeRes(youLoaded), {});

      const wifeLoaded = await load(wife);
      expect(wifeLoaded.stats.gp).to.equal(420);
      expect(wifeLoaded.balance * 4).to.equal(6);
    });
  });

  it('syncs a member loaded by the auth middleware for scoring a task', async () => {
    const team = await createTeam({ _id: generateUUID() });
    const you = await createPlayer({ gp: 300, guilds: [team._id] });
    const wife = await createPlayer({ gp: 120, guilds: [team._id] });
    await load(you);

    // the fields POST /tasks/:id/score/:direction loads
    const authWithHeaders = authWithHeadersFactory({
      userFieldsToInclude: ['achievements', 'guilds', 'items.eggs', 'party', 'stats', 'tasksOrder'],
    });
    const req = generateReq({ headers: { 'x-api-user': wife._id, 'x-api-key': wife.apiToken } });
    const res = { locals: {}, t: key => key };
    await new Promise((resolve, reject) => {
      authWithHeaders(req, res, err => (err ? reject(err) : resolve()));
    });
    const wifeLoaded = res.locals.user;
    expect(wifeLoaded.stats.gp).to.equal(420);

    wifeLoaded.stats.gp += 10; // the task's reward
    await wifeLoaded.save();
    const youLoaded = await load(you);
    expect(youLoaded.stats.gp).to.equal(430);
  });

  it('loads a route that asks for a part of stats, like stats.class', async () => {
    const player = await createPlayer({ gp: 5 });
    const authWithHeaders = authWithHeadersFactory({ userFieldsToInclude: ['items', 'stats.class'] });
    const req = generateReq({ headers: { 'x-api-user': player._id, 'x-api-key': player.apiToken } });
    const res = { locals: {}, t: key => key };
    await new Promise((resolve, reject) => {
      authWithHeaders(req, res, err => (err ? reject(err) : resolve()));
    });
    expect(res.locals.user.stats.class).to.equal('warrior');
  });

  it('still costs a player outside a Team all their Gold on death', async () => {
    const loner = await createPlayer({ gp: 300 });
    const lonerLoaded = await load(loner);
    lonerLoaded.stats.hp = 0;
    reviveWithSharedBalance(lonerLoaded, { language: 'en' });
    expect(lonerLoaded.stats.gp).to.equal(0);
  });
});
