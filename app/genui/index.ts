// Generative UI: agents answer with OpenUI Lang cards (docs/genui.md). Everything here runs under Bun and NSH alike;
// the native renderer is view.tsx, which only the client imports.
export { COMPONENTS, FENCE, GROUPS, MAX_BLOCKS, MAX_PROGRAM, ROOT, library } from "./library";
export { cardTitle, hasUi, lastBlock, segments, withBlock, type Segment } from "./blocks";
export { check, evaluate, normalize, type Check } from "./check";
export { markdownFallback, programMarkdown, toMarkdown } from "./fallback";
export { cardId, cardReplies, composeReply, isCardReply, MAX_REPLY, replyCard, stripMark, type Field } from "./reply";
export { BRAIN_BRIEF, guide, TASK_BRIEF } from "./prompt";
