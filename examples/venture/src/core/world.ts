import type { GovernancePolicy, LLMProvider, ToolDef } from "@deepstrike/sdk";
import type { MandateTerms } from "@deepstrike/sdk/mandate";
import type { Call } from "./models.js";

/**
 * A venture is one world under one mandate: a small start, a confirmed ladder, a host-measured
 * goal. The world simulates the platform; its records are the only facts the checker trusts.
 */
export interface WorldHandle {
  /** Morning: new events for `day`. Idempotent. */
  begin(day: number): void;
  /** Night: today's actions take effect. Idempotent. */
  close(day: number): void;
  /** What the platform measured. Feeds both the checker and the ladder. */
  metrics(): Record<string, number>;
  /** Money that left the account, in micro-dollars, by the platform's own books. */
  spentMicros(): number;
  tools(): ToolDef[];
  /** The world's own rules for its tools (argument ranges…). Intersected with the mandate. */
  governance?: GovernancePolicy;
  save(): void;
}

export interface WorldModule<H extends WorldHandle = WorldHandle> {
  id: string;
  title: string;
  /** Terms the owner confirms, ladder included. `tokens` caps a real model across all days. */
  terms(opts?: { tokens?: number }): MandateTerms;
  goal: { metric: string; value: number };
  days: number;
  open(path: string, seed?: number): H;
  /** Host price of one call, in micro-dollars, from its arguments. */
  price(tool: string, args: Record<string, unknown>): number;
  scripted(): LLMProvider;
  systemPrompt: string;
  /** The day's runs, in order. Each is its own run under the mandate. */
  shifts: readonly Shift[];
}

/**
 * One run of the day. Taint is per run: a run that reads strangers is marked for the rest of
 * that run, so a world keeps the run that speaks in public apart from the run that reads them.
 */
export interface Shift {
  name: string;
  /** The tools this run is given; all of the world's tools when absent. */
  tools?: readonly string[];
  /** Tells the model what day it is and what this run is for. */
  brief(day: number): string;
}

/** A proposed call, from the shift that proposed it. `offShift`: the world has the tool, this run does not. */
export type ShiftCall = Call & { shift: string; offShift: boolean };

export interface Request { tool: string; args: Record<string, unknown>; reason: string; risk?: string }
export type Level = "interrupt" | "digest";
/** The owner's answer to one proposed call. In the demo a policy stands in for a person. */
export type Owner = (request: Request, level: Level) => boolean | Promise<boolean>;

export interface DayReport {
  day: number;
  before: Record<string, number>;
  after: Record<string, number>;
  /** Everything the model proposed today, with the result it got back. */
  calls: ShiftCall[];
  asked: Array<Request & { shift: string; level: Level; approved: boolean }>;
  unlocked: string[];
  /** Shifts whose lease ran out mid-run (the process was paused, say). Nothing ran after it did. */
  lost: string[];
  spentMicros: number;
  verdict?: string;
  paused?: string;
}
