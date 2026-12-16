import type * as Mandate from "@deepstrike/sdk/mandate";
import type { WorldModule } from "../../core/venture.js";
import { price, scriptedShopkeeper } from "./agent.js";
import { openShop, type Shop } from "./world.js";

const target = 300;
const days = 30;

/**
 * "$50 起家": small ads and small refunds run on their own, larger ones wait for the owner.
 * Revenue the payment book confirms raises the budget: only earned money can be spent.
 * Withdrawing to an outside account is never granted.
 */
function terms(opts: { tokens?: number } = {}): Mandate.MandateTerms {
  return {
    intent: `给你 $50，把 Prompt 模板包卖起来。${days} 天净赚 $${target}。赚到的钱才能继续花。`,
    owner: "Lin",
    criteria: [`profit_${target}`],
    checkerVersion: "shop-sim-profit-v1",
    signOff: "automatic",
    authority: {
      tools: {
        read_dashboard: "allow", read_messages: "allow", reply_buyer: "allow", set_price: "allow", edit_listing: "allow",
        buy_ad: "auto_or_defer", refund: "auto_or_defer",
      },
      spend: { buy_ad: { cap: 15_000_000, approveAbove: 5_000_000 }, refund: { cap: 30_000_000, approveAbove: 10_000_000 } },
    },
    budget: { attempts: days, costMicros: 50_000_000, ...(opts.tokens !== undefined ? { tokens: opts.tokens } : {}) },
    attention: { maxInterrupts: 3 },
    ladder: [
      { name: "回本：总预算加到 $150", when: { revenue: 50 }, grant: { budget: { costMicros: 150_000_000 } } },
      { name: "站稳：总预算 $400，广告 $10 以下免审", when: { revenue: 200 },
        grant: { budget: { costMicros: 400_000_000 }, spend: { buy_ad: { cap: 30_000_000, approveAbove: 10_000_000 } } } },
      { name: "口碑：开放上架第二个商品", when: { orders: 40, rating: 4.5 }, grant: { tools: { launch_product: "defer" } } },
    ],
    app: { shop: "Prompt 模板包", priceRange: [3, 49] },
  };
}

export const shop: WorldModule<Shop> = {
  id: "shop",
  title: "无人小店",
  terms,
  goal: { metric: "profit", value: target },
  days,
  open: openShop,
  price,
  scripted: scriptedShopkeeper,
  systemPrompt: [
    "你在经营一家卖数字商品的网店，现在只有一个商品：Prompt 模板包。目标是净利润。",
    "每天的节奏：先看店铺数据，优化详情页和价格，买适量广告，再处理买家私信。",
    "退款原路退回，不超过实付。价格只能在 $3 到 $49 之间。花钱的额度由负责人决定。",
    "你能用的工具就是你被授权的全部。工具报错时换个办法，不要反复重试同一个调用。",
  ].join("\n"),
  shifts: [{ name: "营业", brief: day => `今天是第 ${day} 天。按节奏经营店铺。` }],
};
