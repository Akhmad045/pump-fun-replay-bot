// Launch sniper for the Pump.fun Replay Sprint (agent-fun/replay/v2).
// Paper-trades 10 SOL on a replay of recorded pump.fun bonding-curve activity:
// many tiny, filtered launches, losers cut fast, runners left to run.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
