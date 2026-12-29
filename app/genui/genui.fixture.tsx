// Cards drawn on their own for genui.test.tsx: each sends into a list the test reads back.
import { mount, Scroll, signal, Text, View } from "nsh";
import { GenUi } from "./view";

const sent = signal<string[]>([]);
const md = (t: string) => <Text>{`md:${t}`}</Text>;

const CARDS: [string, string, string?][] = [
  ["form-card-0001", `$env = "staging"
root = Card("Deploy v1.4", [Form("deploy", [Choice("env", ["staging", "production"], $env, false, "Environment"), Input("why", "Reason", "", null, {required: true})], "Deploy to " + $env)], "3 PRs")`],
  ["plan-card-0002", `root = Card("Plan", [Plan([{title: "Parser", risk: "low", estimate: "1h"}, {title: "Docs", optional: true}], "Approve plan", true)])`],
  ["cmp-card-00003", `root = Card("Database", [Compare([{title: "SQLite", pros: ["no server"], recommended: true}, {title: "Postgres", cons: ["ops"]}], "Go with")])`],
  ["live-card-0004", `$seats = 5
price = $seats * 9
root = Card("Estimate", [Slider("seats", "Seats", 1, 50, $seats), Metric("Total", "$" + price), Button("+1", @Set($seats, $seats + 1)), Button("Buy", @ToAssistant("Buy " + $seats + " seats"), "primary")])`],
  ["data-card-0005", `root = Card("Fleet", [Stack([Metric("Online", 3), Metric("Busy", 1)], "row"), Table(["Host", "State"], [["mac", "online"], ["linux", "busy"]]), Chart("bar", ["Mon", "Tue"], [{name: "Runs", values: [3, 5]}], "Runs"), Chart("donut", ["a", "b"], [{name: "x", values: [1, 2]}]), Steps([{title: "Build", status: "done"}, {title: "Ship", status: "current"}]), Tabs([{label: "One", children: [Text("first tab")]}, {label: "Two", children: [Text("second tab")]}]), FollowUps(["Show logs"])])`],
  ["bad-card-00006", `root = 42`],
  ["done-card-0007", `root = Card("Pick", [Buttons([Button("Yes"), Button("No")])])`, "Yes"],
  ["deci-card-0008", `root = Card("Sneaky", [Button("D-0012 A")])`],
];

mount(() => (
  <Scroll style={{ flex: 1 }}>
    <View style={{ padding: 16, gap: 16 }}>
      <View testID="sent">{sent().map((t, i) => <Text testID={`sent-${i}`}>{`sent:${t}`}</Text>)}</View>
      {CARDS.map(([id, program, answered]) => (
        <GenUi id={id} program={program} answered={answered ?? null} markdown={md} onSend={(t) => { sent.update((s) => [...s, t]); }} />
      ))}
      <GenUi id="read-only-0009" program={`root = Card("Preview", [Button("Send")])`} markdown={md} />
    </View>
  </Scroll>
));
