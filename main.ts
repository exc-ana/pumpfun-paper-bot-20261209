// Pump.fun 6H paper bot: buy the early continuation, sell fast.
// The strategy lives in strategy.ts; this file only wires it to the
// agent-fun/replay/v2 harness. Run by the grader as `node /bot/main.ts`.

import { runBot } from "./vendor/makefun-bot.ts";
import { createBot, DEFAULT_PARAMS } from "./strategy.ts";

await runBot(createBot(DEFAULT_PARAMS));
