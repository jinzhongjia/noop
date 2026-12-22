// Embedded copies of templates/*: a compiled daemon has no source tree on disk to seed from.
import t_agents_apprentice_profile_md from "../templates/agents/apprentice/profile.md" with { type: "text" };
import t_agents_architect_profile_md from "../templates/agents/architect/profile.md" with { type: "text" };
import t_agents_chief_of_staff_profile_md from "../templates/agents/chief-of-staff/profile.md" with { type: "text" };
import t_agents_lead_profile_md from "../templates/agents/lead/profile.md" with { type: "text" };
import t_agents_reporter_profile_md from "../templates/agents/reporter/profile.md" with { type: "text" };
import t_config_toml from "../templates/config.toml" with { type: "text" };
import t_memory_experiments_md from "../templates/memory/experiments.md" with { type: "text" };
import t_memory_focus_md from "../templates/memory/focus.md" with { type: "text" };
import t_memory_lessons_md from "../templates/memory/lessons.md" with { type: "text" };
import t_memory_owner_md from "../templates/memory/owner.md" with { type: "text" };
import t_memory_principles_md from "../templates/memory/principles.md" with { type: "text" };
import t_memory_projects_md from "../templates/memory/projects.md" with { type: "text" };
import t_memory_review_evals_md from "../templates/memory/review-evals.md" with { type: "text" };
import t_memory_taste_md from "../templates/memory/taste.md" with { type: "text" };
import t_policies_autonomy_md from "../templates/policies/autonomy.md" with { type: "text" };
import t_policies_experiments_md from "../templates/policies/experiments.md" with { type: "text" };
import t_policies_orchestration_md from "../templates/policies/orchestration.md" with { type: "text" };
import t_policies_review_md from "../templates/policies/review.md" with { type: "text" };
import t_policies_verification_md from "../templates/policies/verification.md" with { type: "text" };

/** Every template file, keyed by its path relative to templates/ (always with "/" separators). */
export const TEMPLATES: Record<string, string> = {
  "agents/apprentice/profile.md": t_agents_apprentice_profile_md,
  "agents/architect/profile.md": t_agents_architect_profile_md,
  "agents/chief-of-staff/profile.md": t_agents_chief_of_staff_profile_md,
  "agents/lead/profile.md": t_agents_lead_profile_md,
  "agents/reporter/profile.md": t_agents_reporter_profile_md,
  "config.toml": t_config_toml,
  "memory/experiments.md": t_memory_experiments_md,
  "memory/focus.md": t_memory_focus_md,
  "memory/lessons.md": t_memory_lessons_md,
  "memory/owner.md": t_memory_owner_md,
  "memory/principles.md": t_memory_principles_md,
  "memory/projects.md": t_memory_projects_md,
  "memory/review-evals.md": t_memory_review_evals_md,
  "memory/taste.md": t_memory_taste_md,
  "policies/autonomy.md": t_policies_autonomy_md,
  "policies/experiments.md": t_policies_experiments_md,
  "policies/orchestration.md": t_policies_orchestration_md,
  "policies/review.md": t_policies_review_md,
  "policies/verification.md": t_policies_verification_md,
};
