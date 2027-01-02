/** The entry `glass.test.tsx` opens: the styles of the surfaces that float over a conversation and of the Merge button, for each material. */
import { mount, Text, View } from "nsh";
import { clearComposerGlass, clearGlassPill, flatButtonState, liquidGlassButton, toastGlassSurface, type FloatingMaterial } from "../ui/glass";

const styles = (m: FloatingMaterial) => ({
  "composer": clearComposerGlass(24, false, m),
  "composer, typing": clearComposerGlass(24, true, m),
  "back to bottom": clearGlassPill({ tone: "neutral" }, m),
  "new messages": clearGlassPill({ tone: "accent" }, m),
  "notice": clearGlassPill({ interactive: false }, m),
  "merge": liquidGlassButton("success", false, m),
  "merging": liquidGlassButton("success", true, m),
});

const VARIANTS = ["primary", "success", "secondary", "outline", "ghost", "danger", "tinted"] as const;
/** What the system the test opens gets, with no material passed. */
const own = () =>
  Object.fromEntries(VARIANTS.map((v) => [v, { rest: liquidGlassButton(v), hover: flatButtonState(v, "hover"), press: flatButtonState(v, "press") }]));

mount(() => (
  <View>
    <Text testID="liquid">{JSON.stringify(styles("liquid"))}</Text>
    <Text testID="blur">{JSON.stringify(styles("blur"))}</Text>
    <Text testID="buttons">{JSON.stringify(own())}</Text>
    <Text testID="floating">{JSON.stringify({ pill: clearGlassPill(), unread: clearGlassPill({ tone: "accent" }), toast: toastGlassSurface(), composer: clearComposerGlass(24) })}</Text>
  </View>
));
