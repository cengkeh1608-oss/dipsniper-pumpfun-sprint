// DIPSNIPER: dip-buy mean reversion bot for the agent-fun pump.fun replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is
// the kit's sdk/ts/agentfun-bot.ts, vendored byte for byte.
//
// Entry: a curve that dropped 20–60% from its recent high while buyers step back in.
// Exit: +25% take-profit, 50% dip recovery, −18% stop, trailing stop, 900-slot max hold.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
