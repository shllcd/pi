import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

interface SkillLike {
  readonly name: string;
}

interface SkillResult {
  skills: SkillLike[];
  diagnostics: unknown[];
}

interface SkillState {
  disabled: Set<string>;
}

interface SkillLoaderPrototype {
  getSkills: (this: unknown) => SkillResult;
  [SKILL_STATE_KEY]?: SkillState;
}

const SKILL_STATE_KEY = Symbol.for("@shllcd/pi-profile.skill-state");
const prototype = DefaultResourceLoader.prototype as unknown as SkillLoaderPrototype;

function state(): SkillState {
  const existing = prototype[SKILL_STATE_KEY];
  if (existing) return existing;
  const created: SkillState = { disabled: new Set() };
  prototype[SKILL_STATE_KEY] = created;
  const originalGetSkills = Object.getOwnPropertyDescriptor(prototype, "getSkills")?.value as ((this: unknown) => SkillResult) | undefined;
  if (!originalGetSkills) return created;
  prototype.getSkills = function filteredGetSkills(this: unknown): SkillResult {
    const result = originalGetSkills.call(this);
    const current = prototype[SKILL_STATE_KEY];
    if (!current || current.disabled.size === 0) return result;
    return {
      ...result,
      skills: result.skills.filter((skill) => !current.disabled.has(skill.name)),
    };
  };
  return created;
}

export function setDisabledSkillNames(names: Iterable<string>): void {
  state().disabled = new Set(names);
}
