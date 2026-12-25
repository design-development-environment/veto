# Veto

Tiny, mobile-first group decision app for when everyone says "anything is fine" and then rejects everything.

- Host types **3–8 options** (plus optional voting deadline) and shares one link or QR code to the group chat.
- Friends open it on their phones — **no login, no app**.
- Each friend types a name, gets **exactly ONE veto**, and thumbs up whatever they like.
- Picks stay hidden (enforced by Supabase RLS + RPCs) until the host hits **Reveal**.
- Live voted count updates safely during voting without revealing any picks or hashes.
- Vetoed options get knocked out one by one in a full-screen reveal, and the winner pops up big.
- **Tie?** Spin the wheel. **Everything vetoed?** Roast the group and go again.
- **Light / Dark / System** theme toggle loads flash-free via CSP-safe `/theme-init.js`.
- **Room expiry:** Built and **switched OFF (`room_expiry_enabled = 'false'`) by default**. Existing rooms are untouched and no data is auto-deleted.

See [`docs/contract.md`](docs/contract.md) for the frontend ↔ backend contract.
