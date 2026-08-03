/** Driven port: randomness/identity. Mirrors `executors/base.ts`'s
 * `injectCandidateSkill` collision-avoidance suffix (currently
 * `randomUUID().replace(/-/g, "").slice(0, 8)`). */
export interface IdsPort {
  /** First 8 hex chars of a fresh UUID v4. */
  shortHexId(): string;
}
