import { createAnimatedValue, effect, reduceMotion, View } from "nsh";
import type { AnimatedValue } from "nsh";
import { alpha, colors, motion } from "./theme";
import { L } from "../i18n";

/** A value that springs toward `target()` (no motion animation when the system asks for reduced motion). */
export function follow(target: () => number, spring: { stiffness: number; damping: number } = motion.control): AnimatedValue {
  const v = createAnimatedValue(target());
  let shown = target();
  effect(() => {
    const next = target();
    if (next === shown) return;
    shown = next;
    if (reduceMotion()) v.set(next);
    else v.spring(next, spring);
  });
  return v;
}

export function Spinner(props: { size: number; tint: string }) {
  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        borderRadius: props.size / 2,
        borderWidth: Math.max(1.5, props.size / 8),
        borderColor: alpha(props.tint, 0.25),
        borderTopColor: props.tint,
        animationName: "spin",
        animationDuration: 800,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

/** Three breathing dots while an answer is being prepared. */
export function ThinkingDots(props: { size?: number; testID?: string }) {
  const dot = props.size ?? 7;
  const still = reduceMotion();
  const breath = (i: number) => {
    const v = createAnimatedValue(0.25);
    if (still) v.set(0.6);
    else v.keyframes(
      [{ offset: 0, value: 0.25 }, { offset: 0.1 + i * 0.14, value: 0.25 }, { offset: 0.3 + i * 0.14, value: 1 }, { offset: 0.55 + i * 0.14, value: 0.25 }, { offset: 1, value: 0.25 }],
      { duration: 1400, easing: "easeInOut", iterations: "infinite" },
    );
    return v;
  };
  return (
    <View testID={props.testID ?? "thinking-dots"} role="status" accessibilityLabel={L("Thinking", "思考中")} style={{ flexDirection: "row", alignItems: "center", gap: dot * 0.75, height: 22 }}>
      {[0, 1, 2].map((i) => {
        const v = breath(i);
        return <View style={{ width: dot, height: dot, borderRadius: dot / 2, backgroundColor: colors.text, opacity: v, transform: [{ scale: v.interpolate({ inputRange: [0.25, 1], outputRange: [0.8, 1] }) }] }} />;
      })}
    </View>
  );
}
