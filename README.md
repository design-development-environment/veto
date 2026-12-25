# Veto

Tiny, mobile-first group decision app for when everyone says "anything is fine" and then rejects everything.

- Host types **3–8 options** and shares one link to the group chat.
- Friends open it on their phones — **no login, no app**.
- Each friend types a name, gets **exactly ONE veto**, and thumbs up whatever they like.
- Picks stay hidden (enforced by Supabase RLS + RPCs) until the host hits **Reveal**.
- Vetoed options get knocked out one by one, and the winner pops up big.
- **Tie?** Spin the wheel. **Everything vetoed?** Roast the group and go again.

See [`docs/contract.md`](docs/contract.md) for the frontend ↔ backend contract.
