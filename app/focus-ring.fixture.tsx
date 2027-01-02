/** A dialog whose first control is an icon button, for `focus-ring.test.tsx`. */
import { mount, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Button, IconButton } from "./ui";

const open = signal(false);

mount(() => (
  <View style={{ flex: 1, padding: 20, alignItems: "flex-start" }}>
    <Button label="Open" testID="open" onPress={() => open.set(true)} />
    <Dialog open={open()} onOpenChange={(e) => open.set(e.open)}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <IconButton icon="download" label="First" testID="first" onPress={() => {}} />
        <Button label="Second" variant="outline" testID="second" onPress={() => {}} />
        <Text>Body</Text>
      </View>
    </Dialog>
  </View>
));
