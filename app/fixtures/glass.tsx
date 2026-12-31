/** The entry `glass.test.tsx` opens: the styles of the surfaces that float over a conversation and of the Merge button, for each material. */
import { mount, Text, View } from "nsh";
import { clearComposerGlass, clearGlassPill, liquidGlassButton, type FloatingMaterial } from "../ui/glass";

const styles = (m: FloatingMaterial) => ({
  "composer": clearComposerGlass(24, false, m),
  "composer, typing": clearComposerGlass(24, true, m),
  "back to bottom": clearGlassPill({ tone: "neutral" }, m),
  "new messages": clearGlassPill({ tone: "accent" }, m),
  "notice": clearGlassPill({ interactive: false }, m),
  "merge": liquidGlassButton("success", false, m),
  "merging": liquidGlassButton("success", true, m),
});

mount(() => (
  <View>
    <Text testID="liquid">{JSON.stringify(styles("liquid"))}</Text>
    <Text testID="blur">{JSON.stringify(styles("blur"))}</Text>
  </View>
));
