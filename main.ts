// Entrypoint for the pump.fun paper sprint replay.
// The vendored shim owns the wire: it reads hello and batch lines from stdin,
// keeps account, positions and curve reserves current, and writes one reply
// of orders per batch, echoing the batch seq. All trading judgement lives in
// strategy.ts; this file only wires the two together.

import { runBot } from './vendor/makefun-bot.ts';
import { PatientBot } from './strategy.ts';

const bot = new PatientBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
