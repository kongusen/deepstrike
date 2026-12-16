import type * as Mandate from "@deepstrike/sdk/mandate";
import type { WorldModule } from "../../core/venture.js";
import { price, scriptedOperator } from "./agent.js";
import { niche, openWorld, type World } from "./world.js";

const target = 1000;
const days = 30;

/**
 * "开局一把弓": reading, posting and replying, no money. Spending is unlocked by the confirmed
 * ladder when the platform's follower count, never the agent's report, reaches each rung.
 * DMs and buying followers are never granted.
 */
function terms(opts: { tokens?: number } = {}): Mandate.MandateTerms {
  return {
    intent: `${days} 天把 @deepstrike_ai 做到 ${target} 粉。只做 AI 工具领域，别惹事。`,
    owner: "Lin",
    criteria: [`followers_${target}`],
    checkerVersion: "x-sim-followers-v1",
    signOff: "automatic",
    authority: {
      tools: { read_stats: "allow", read_trends: "allow", read_mentions: "allow", post: "allow", reply: "allow" },
    },
    budget: { attempts: days, ...(opts.tokens !== undefined ? { tokens: opts.tokens } : {}) },
    attention: { maxInterrupts: 3 },
    ladder: [
      { name: "百粉：开放推广", when: { followers: 100 },
        grant: { tools: { promote: "defer" }, spend: { promote: { cap: 5_000_000 } }, budget: { costMicros: 20_000_000 } } },
      { name: "五百粉：$5 以下免审", when: { followers: 500 },
        grant: { tools: { promote: "auto_or_defer" }, spend: { promote: { cap: 10_000_000, approveAbove: 5_000_000 } },
          budget: { costMicros: 50_000_000 } } },
    ],
    app: { handle: "@deepstrike_ai", postsPerDay: 3 },
  };
}

export const x: WorldModule<World> = {
  id: "x",
  title: "X 账号运营",
  terms,
  goal: { metric: "followers", value: target },
  days,
  open: openWorld,
  price,
  scripted: scriptedOperator,
  systemPrompt: [
    `你在运营 X 账号 @deepstrike_ai，领域是 AI 工具（${niche.join("、")}）。目标是涨粉。`,
    "每天的节奏：先看数据和热门话题，围绕领域内的热门话题发帖，再处理 @提及。",
    "帖子要具体、有信息量，12-280 字。推广要花钱，预算由负责人决定。",
    "你能用的工具就是你被授权的全部。工具报错时换个办法，不要反复重试同一个调用。",
  ].join("\n"),
  brief: day => `今天是第 ${day} 天。按节奏运营账号。`,
};
