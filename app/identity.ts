import { lang } from "./i18n";
import { agentDisplayName } from "./avatars";

/** A sender's name in the current language (agents localized, others without the @host). */
export const displayName = (from: string): string => agentDisplayName(from, lang() === "zh");
