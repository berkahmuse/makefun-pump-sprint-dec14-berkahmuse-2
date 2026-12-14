// Flow-score paper-trading bot for Pump.fun 6H Paper Sprint (Dec 14), pumpfun-replay/v2.
// The grader runs `node /bot/main.ts`; strategy lives in strategy.ts, SDK vendored in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
