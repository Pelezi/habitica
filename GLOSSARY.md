# Habitica Self-Hosted (Pelezi)

A private Habitica instance for a single household, where the members of one Team share their money.

## Language

**Team**:
A Group Plan: the paid-upstream group type that this fork makes free. The household plays as one Team.
_Avoid_: Group plan (in prose), guild, party

**Shared Balance**:
The Gold and Gems a Team owns together. Every member sees the same amounts, and anything a member earns or spends changes it for everyone.
_Avoid_: Group bank, wallet, pool, money

**Share**:
One member's portion of the Shared Balance: the Shared Balance divided by the number of members. It is what a leaving member takes, and the Gold a member loses on Death.
_Avoid_: Cut, part

**Gold**:
The currency earned from tasks and spent on rewards and gear. It is part of the Shared Balance.
_Avoid_: GP, coins

**Gems**:
The premium currency, bought with Gold in this fork. It is part of the Shared Balance.
_Avoid_: Balance (that is the stored field, not the currency)

**Mystic Hourglasses**:
The subscriber currency. Each player keeps their own; it is not part of the Shared Balance.
_Avoid_: Hourglasses (alone is fine in prose)
