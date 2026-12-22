import { runTrackAEval, runTrackBEval } from "./index.js";

const trackA = await runTrackAEval();
const trackB = await runTrackBEval();

console.log("=== DeepStrike v0.3 Dual-Track Eval Report ===");
console.log("Track A (scripted regression gate; token counts and cost are not model measurements):", JSON.stringify(trackA, null, 2));
console.log("Track B (7-Day Always-On):", JSON.stringify(trackB, null, 2));

if (!trackA.passed_gate || !trackB.passed_gate) {
  console.error("EVAL GATES FAILED:", { trackA: trackA.gate_reasons, trackB: trackB.gate_reasons });
  process.exit(1);
}
console.log("ALL DUAL-TRACK RELEASE GATES GREEN.");
