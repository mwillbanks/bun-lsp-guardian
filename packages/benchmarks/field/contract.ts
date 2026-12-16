export type Arm = "cli" | "guardian";
export type Phase = "pilot" | "full";
export type Scenario =
  | "leaf"
  | "assertion"
  | "transitive"
  | "diagnostics"
  | "coverage"
  | "concurrent"
  | "handoff";
export interface Pair {
  readonly key: string;
  readonly scenario: Scenario;
  readonly seed: number;
  readonly repetition: number;
  readonly order: readonly [Arm, Arm];
  readonly digest: string;
}
export interface Fixture {
  root: string;
  home: string;
  cache: string;
  digest: string;
  cleanup: () => void;
  issue: string;
  reviewerIssue?: string;
  total: number;
}
