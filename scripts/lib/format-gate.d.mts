/** Types for `format-gate.mjs`, which the plain-node gate script imports. */
export type FormatVerdict = "clean" | "grandfathered" | "violation";

export function classifyFormatFile(state: {
  formattedNow: boolean;
  existedAtBase: boolean;
  formattedAtBase?: boolean;
}): FormatVerdict;

export function baseCandidates(env?: NodeJS.ProcessEnv): string[];
