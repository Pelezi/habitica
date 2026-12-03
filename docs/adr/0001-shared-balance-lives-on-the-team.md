# The Shared Balance lives on the Team; a member's own Gold and Gems are a copy

The official Android app, pointed at this server through its custom server URL, only reads and changes a player's own Gold (`stats.gp`) and Gems (`balance`), so the Shared Balance has to appear there. We store the real amounts on the Team, copy them into the member's own fields at the start of every request, and after the request apply whatever the member's fields changed by to the Team in one atomic increment. This keeps the existing buy, sell, task, spell and quest code untouched and lets two members act at the same moment without one overwriting the other.

## Considered Options

- **Write the new total to every member on each change**: rejected because concurrent requests from two members race and one change is lost, and every money-changing code path would need to know about the other members.
- **A separate group bank with deposit and withdraw**: rejected because the official app has no screen for it.

## Consequences

- A member's own `stats.gp` and `balance` are not the source of truth while they are in a Team; do not "fix" code that overwrites them from the Team.
- Each user stores `sharedBalanceSync`: their Team and the amounts their copy had at the last sync. Code that changes Gold or Gems without saving the document (the quest rewards' `$inc`, gifts to a user loaded outside auth, admin edits) needs no special handling: the difference is moved into the Team on that user's next request. Leaving (or the plan ending) is settled the same way, lazily; only deleting a Team pays out the Shares at once, because nothing would be left to settle with.
- Death, leaving the Team (including the Team ending) and joining the Team are the only places with Shared-Balance-specific rules (lose a Share, take a Share, add your own money); Rebirth and Reset leave the Shared Balance untouched.
- The app only learns the Shared Balance from replies to its own requests, so it can show a stale amount until the member acts or refreshes. The server checks a purchase against the Shared Balance as it was when the request started, so two members spending the same Gold at the same moment can take it below zero; for a household this was accepted rather than adding a guard.
