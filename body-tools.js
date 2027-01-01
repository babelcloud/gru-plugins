// The bodies the owner gave the agent, as two tools, for agents that have no other way to a server of tools.
// What a body can do is Gru's to say, so a new one needs no new plugin.
const LIMIT = 30_000;

export const BODY_TOOLS = [
  {
    name: "gru_body_functions",
    label: "Gru bodies",
    description: "What you can do with the bodies your owner gave you in the Gru App: devices with a camera, microphone, speaker, screen, lock and so on. Without a name it lists the functions; with one it says how to call it.",
    parameters: { type: "object", properties: { name: { type: "string" } } },
    async run(gru, { name }) {
      const { tools } = await gru.bodies("tools/list");
      if (!name) return [words(tools.map((tool) => `${tool.name}: ${tool.description.split(/(?<=\.)\s/)[0]}`).join("\n"))];
      const tool = tools.find((one) => one.name === name);
      if (!tool) throw new Error(`There is no ${name}`);
      return [words(JSON.stringify(tool))];
    },
  },
  {
    name: "gru_body_call",
    label: "Use a Gru body",
    description: "Call one of the functions that gru_body_functions lists, for example list_bodies, look, say or show.",
    parameters: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } }, required: ["name"] },
    async run(gru, { name, arguments: given }) {
      const { content, isError } = await gru.bodies("tools/call", { name, arguments: given ?? {} });
      if (isError) throw new Error(content.map((part) => part.text ?? "").join("\n"));
      return content.map((part) => (part.type === "text" ? words(part.text) : part));
    },
  },
];

const words = (text) => ({ type: "text", text: text.length <= LIMIT ? text : `${text.slice(0, LIMIT)}\n[The rest is cut.]` });
