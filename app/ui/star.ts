// How a star looks and reads, the same on a task and on its pull request.
import { L } from "../i18n";
import { colors, isDark } from "./theme";

/** A clear yellow: the warning color is a brown on light pages. */
export const starColor = () => (isDark() ? colors.warn : "#eab308");
export const starLabel = (on: boolean) => (on ? L("Remove star", "取消星标") : L("Star", "加星标"));
