/** A Markdown text with images and videos beside the app's viewer, for `media-viewer.test.tsx`. */
import { mount, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { parseHubMarkdown } from "../markdown";
import { layers } from "../layers";
import { VIDEO } from "../markdown-media";
import { MarkdownImage, MarkdownVideo } from "../ui/markdown-media";
import { MediaViewer } from "../ui/media-viewer";

const RED = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAEUlEQVR42mM4YWODFTFQTwIA4k0oAUZvm1sAAAAASUVORK5CYII=";
const GREEN = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAEUlEQVR42mOwWRCFFTFQTwIAjo0mwfXm/E8AAAAASUVORK5CYII=";
const BLUE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAEUlEQVR42mOwiTqBFTFQTwIAetwrwc8NFQgAAAAASUVORK5CYII=";
const CLIP = "https://github.com/user-attachments/assets/57907707-eb12-4bfb-98a0-9050712f4a04";
const TEXT = `| Before | After |
|---|---|
| <img width="200" alt="before" src="${RED}"> | <img width="200" alt="after" src="${GREEN}"> |

${CLIP}

[![linked](${BLUE})](https://example.com)`;

function App() {
  const doc = () => parseHubMarkdown(TEXT, true);
  return (
    <View style={{ flex: 1, padding: 20 }}>
      <TextView
        document={doc()}
        renderImage={(image, context) => <MarkdownImage image={image} linked={!!context.link} doc={doc} />}
        renderCustom={(node) => node.name === VIDEO ? <MarkdownVideo src={node.attributes?.src ?? ""} inline={!!node.attributes?.inline} doc={doc} /> : null}
      />
      <Text testID="layers">{`layers ${layers().length}`}</Text>
      <MediaViewer />
    </View>
  );
}

mount(App);
