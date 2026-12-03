import mongoose from 'mongoose';
import common from '../../common';

// The members of a Team share their Gold and Gems: the Shared Balance.
// The real amounts live on the Team; a member's own stats.gp and balance are a copy,
// refreshed on every request, so the official apps keep working unchanged.
// See docs/adr/0001-shared-balance-lives-on-the-team.md and GLOSSARY.md

// Models are looked up lazily: the user model's hooks use this module
function Group () {
  return mongoose.model('Group');
}

function User () {
  return mongoose.model('User');
}

const NOTHING = { gp: 0, balance: 0 };

function isTeam (group) {
  return Boolean(group.purchased && group.purchased.plan && group.purchased.plan.customerId);
}

// A member's portion: the Shared Balance divided by the number of members,
// rounded down to whole Gold and whole Gems (balance is Gems / 4)
export function shareOf (sharedBalance) {
  const members = Math.max(sharedBalance.memberIds.length, 1);
  return {
    gp: Math.floor(sharedBalance.gp / members),
    balance: Math.floor((sharedBalance.balance * 4) / members) / 4,
  };
}

// A player's money follows the first Team they joined (user.guilds keeps the join order)
async function findTeam (user) {
  if (!user.guilds || user.guilds.length === 0) return null;
  const groups = await Group()
    .find({ _id: { $in: user.guilds } })
    .select('_id purchased.plan.customerId')
    .lean()
    .exec();
  const teams = groups.filter(isTeam);
  const teamId = user.guilds.find(id => teams.some(team => team._id === id));
  return teamId || null;
}

// Joining adds the member's own money; a member already in moves in only what their
// copy changed by outside of a save since the last sync (e.g. quest Gold).
// Returns null when the Team is gone.
async function joinOrRefresh (teamId, userId, own, outside) {
  const joined = await Group().findOneAndUpdate(
    { _id: teamId, 'sharedBalance.memberIds': { $ne: userId } },
    {
      $inc: { 'sharedBalance.gp': own.gp, 'sharedBalance.balance': own.balance },
      $addToSet: { 'sharedBalance.memberIds': userId },
    },
    { new: true },
  ).select('sharedBalance').lean()
    .exec();
  if (joined) return joined.sharedBalance;

  const team = await Group().findOneAndUpdate(
    { _id: teamId },
    { $inc: { 'sharedBalance.gp': outside.gp, 'sharedBalance.balance': outside.balance } },
    { new: true },
  ).select('sharedBalance').lean()
    .exec();
  return team ? team.sharedBalance : null;
}

// The member left the Team (or its plan ended): they take their Share with them.
// Returns null when the Team no longer counts them.
async function takeShare (teamId, userId, outside) {
  const team = await Group().findOne({ _id: teamId, 'sharedBalance.memberIds': userId })
    .select('sharedBalance').lean()
    .exec();
  if (!team) return null;

  const share = shareOf({
    ...team.sharedBalance,
    gp: team.sharedBalance.gp + outside.gp,
    balance: team.sharedBalance.balance + outside.balance,
  });
  const result = await Group().updateOne({ _id: teamId, 'sharedBalance.memberIds': userId }, {
    $inc: {
      'sharedBalance.gp': outside.gp - share.gp,
      'sharedBalance.balance': outside.balance - share.balance,
    },
    $pull: { 'sharedBalance.memberIds': userId },
  }).exec();
  return result.modifiedCount === 1 ? share : null;
}

function differenceSince (lastSync, own) {
  return { gp: own.gp - lastSync.gp, balance: own.balance - lastSync.balance };
}

function isNothing (amounts) {
  return amounts.gp === 0 && amounts.balance === 0;
}

// Parallel requests load the same sync point. Only the request that moves the user's
// stored sync point away from lastSync may settle what lies between them; the
// others see that it was settled already.
async function claimSyncPoint (userId, lastSync, update) {
  const result = await User().updateOne({
    _id: userId,
    'sharedBalanceSync.teamId': lastSync.teamId,
    'sharedBalanceSync.gp': lastSync.gp,
    'sharedBalanceSync.balance': lastSync.balance,
  }, update).exec();
  return result.modifiedCount === 1;
}

async function storedMoney (userId) {
  const stored = await User().findById(userId).select('stats.gp balance').lean()
    .exec();
  return { gp: stored.stats.gp, balance: stored.balance };
}

// Settles a Team the user has left; returns the money the user now owns
async function leaveTeam (user, lastSync, own) {
  const claimed = await claimSyncPoint(user._id, lastSync, { $unset: { sharedBalanceSync: 1 } });
  // Another request (or the Team's deletion) settled it already
  if (!claimed) return storedMoney(user._id);

  const share = await takeShare(lastSync.teamId, user._id, differenceSince(lastSync, own));
  return share || own;
}

// Copies the Shared Balance into the user's own Gold and Gems, settling a Team the
// user has left. Called when a request loads the user; the user must have stats.gp,
// balance, guilds and sharedBalanceSync loaded.
export async function syncSharedBalance (user) {
  // Partly loaded users are skipped; their changes are picked up on the next full load
  const loaded = ['stats', 'balance', 'guilds', 'sharedBalanceSync'].every(field => user.isSelected(field));
  if (!loaded) return;

  const teamId = await findTeam(user);
  const lastSync = user.sharedBalanceSync && user.sharedBalanceSync.teamId
    ? user.sharedBalanceSync.toObject()
    : null;
  if (!teamId && !lastSync) return;

  let own = { gp: user.stats.gp || 0, balance: user.balance || 0 };

  if (lastSync && lastSync.teamId !== teamId) {
    own = await leaveTeam(user, lastSync, own);
  }

  let synced = null;
  if (teamId) {
    let outside = lastSync && lastSync.teamId === teamId
      ? differenceSince(lastSync, own)
      : NOTHING;
    if (!isNothing(outside)) {
      const claimed = await claimSyncPoint(user._id, lastSync, {
        $set: { 'sharedBalanceSync.gp': own.gp, 'sharedBalanceSync.balance': own.balance },
      });
      if (!claimed) outside = NOTHING;
    }
    const shared = await joinOrRefresh(teamId, user._id, own, outside);
    // When the Team was deleted meanwhile, its payout already reached the stored user
    if (!shared) return;
    synced = { teamId, gp: shared.gp, balance: shared.balance };
    own = { gp: shared.gp, balance: shared.balance };
    user.$locals.sharedBalance = { teamId, memberIds: shared.memberIds };
  }

  const unchanged = own.gp === user.stats.gp && own.balance === user.balance
    && synced && lastSync && synced.teamId === lastSync.teamId
    && synced.gp === lastSync.gp && synced.balance === lastSync.balance;
  // Nothing to store: also avoids bumping the user's _v on every request
  if (unchanged) return;

  await User().updateOne({ _id: user._id }, synced
    ? { $set: { 'stats.gp': own.gp, balance: own.balance, sharedBalanceSync: synced } }
    : { $set: { 'stats.gp': own.gp, balance: own.balance }, $unset: { sharedBalanceSync: 1 } }).exec();

  // Already stored: the request's own save must not write these again later,
  // which could undo a payout made in between
  user.stats.gp = own.gp;
  user.balance = own.balance;
  user.sharedBalanceSync = synced || {};
  ['stats.gp', 'balance', 'sharedBalanceSync'].forEach(path => user.unmarkModified(path));
  // the updateOne above bumped the stored _v (see the user's pre-updateOne hook)
  if (user.isSelected('_v') && typeof user._v === 'number') {
    user._v += 1;
    user.unmarkModified('_v');
  }
}

// A Team is about to be deleted (its last member left): everyone it still counts
// gets their Share now, because there will be no Team left to settle with later.
export async function payOutDeletedTeam (teamId) {
  const team = await Group().findById(teamId).select('sharedBalance').lean()
    .exec();
  const sharedBalance = team && team.sharedBalance;
  if (!sharedBalance || !sharedBalance.memberIds || sharedBalance.memberIds.length === 0) return;

  const share = shareOf(sharedBalance);
  await User().updateMany(
    { _id: { $in: sharedBalance.memberIds }, 'sharedBalanceSync.teamId': teamId },
    { $set: { 'stats.gp': share.gp, balance: share.balance }, $unset: { sharedBalanceSync: 1 } },
  ).exec();
}

// A deleted account no longer counts as a member; its Share stays with the Team
export async function forgetDeletedMember (userId) {
  await Group().updateMany(
    { 'sharedBalance.memberIds': userId },
    { $pull: { 'sharedBalance.memberIds': userId } },
  ).exec();
}

// Runs at the end of the user's pre-save hook (after Gold is capped and floored):
// whatever the member's copy changed by since the sync is moved into the Team,
// and the sync point moves with it so a second save doesn't count it twice.
// Only users synced by this process are handled; anything else is picked up
// as a change made around the document on their next sync.
export function prepareSharedBalanceChange (user) {
  const synced = user.$locals.sharedBalance;
  if (!synced) return;

  const own = { gp: user.stats.gp, balance: user.balance };
  const change = differenceSince(user.sharedBalanceSync, own);
  if (change.gp === 0 && change.balance === 0) return;

  user.sharedBalanceSync.gp = user.stats.gp;
  user.sharedBalanceSync.balance = user.balance;

  const pending = user.$locals.sharedBalanceChange || NOTHING;
  user.$locals.sharedBalanceChange = {
    gp: pending.gp + change.gp,
    balance: pending.balance + change.balance,
  };
}

// Runs after the user is saved, so a failed save never moves Team money
export async function applySharedBalanceChange (user) {
  const change = user.$locals.sharedBalanceChange;
  if (!change) return;
  delete user.$locals.sharedBalanceChange;

  await Group().updateOne({ _id: user.$locals.sharedBalance.teamId }, {
    $inc: { 'sharedBalance.gp': change.gp, 'sharedBalance.balance': change.balance },
  }).exec();
}

// Death costs a Team member their Share of the Gold instead of all of it.
// Gems are never touched by death.
export function reviveWithSharedBalance (user, req) {
  const synced = user.$locals.sharedBalance;
  const goldBefore = user.stats.gp;
  const result = common.ops.revive(user, req);
  if (synced) {
    const { gp: share } = shareOf({ gp: goldBefore, balance: 0, memberIds: synced.memberIds });
    user.stats.gp = goldBefore - share;
  }
  return result;
}

// Rebirth and Reset are a member's own choice: the Gold they reset belongs to the Team,
// so it is put back. Gems they cost still come out of the Shared Balance.
export function keepSharedGold (user, goldBefore) {
  if (user.$locals.sharedBalance) user.stats.gp = goldBefore;
}
