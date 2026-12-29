import { mount, View } from "nsh";
import { createSettingsToast, SettingsToast } from "../../src/settings/settings-toast";
import { Button } from "../../src/ui";

function App() {
  const toast = createSettingsToast();
  return (
    // Centered: a phone's toast covers the top of the screen, a desktop's the bottom right.
    <View style={{ flex: 1, padding: 24, gap: 8, justifyContent: "center" }}>
      <Button testID="ok" label="Merge" onPress={() => toast.show("Merged noop#1")} />
      <Button testID="fail" label="Fail" onPress={() => toast.show("PR has merge conflicts.", "danger")} />
      <SettingsToast state={toast} />
    </View>
  );
}
mount(App);
