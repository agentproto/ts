export const widgetDoc = {
  family: "widget",
  title: "Widgets",
  summary: "List and send invented widgets.",
  whenToUse: ["Find a widget.", "Send a widget to a peer."],
  workflow: ["Call `widget_list` to get an `id`.", "Call `widget_send` with that `id`."],
  cliCommands: [{ verb: "widget", command: "agentproto widget list", note: "Same as the list tool." }],
  seeAlso: ["gadget"],
  tools: {
    widget_list: {
      effect: "read",
      examples: [
        { label: "Latest ten", args: { limit: 10 }, outcome: "Ten rows." },
        { label: "Only kind a", args: { kind: "a" }, outcome: "Rows of kind a." },
      ],
      returns: "`rows[].id`.",
      pitfalls: ["`limit` above 100 is clamped."],
    },
    widget_send: {
      effect: "external",
      examples: [{ label: "Send by web", args: { id: "w1", to: "peer", channel: "web" }, outcome: "Delivered." }],
      returns: "`delivered`.",
      humanGate: { when: "when `channel` is `mail`", action: "Press Send in the mail window." },
    },
  },
}

export const gadgetDoc = {
  family: "gadget",
  title: "Gadgets",
  summary: "Ping invented gadgets.",
  whenToUse: ["Check a gadget."],
  workflow: ["Call `gadget_ping`."],
  cliCommands: [],
  seeAlso: [],
  tools: {
    gadget_ping: {
      effect: "read",
      examples: [{ label: "Ping", args: {}, outcome: "Latency in ms." }],
      returns: "`latencyMs`.",
    },
  },
}
