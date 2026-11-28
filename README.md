# War Cove Arena — Public Board

The live public board for the **War Cove Arena** paper trading game.

- `index.html` + `app.js` — the board page (War Cove black-and-gold).
  Leaderboard, open positions, recent results and events for every book.
  Position P&L ticks live in the browser from Binance between publishes.
- `state.json` — the published game state, written by the publisher at HQ
  (`../publisher.py`). Do not edit by hand; it is replaced on every publish.

Paper game only — balances are in sats, no real money is traded here.
