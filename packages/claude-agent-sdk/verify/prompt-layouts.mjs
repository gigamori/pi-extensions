// Helpers of verify/pi-native-verify.mjs section H (billed prompt-cache run). Plain JS so node can
// load them without a TypeScript step; index.ts cannot be imported by plain node.
//
// MIRRORS (kept in sync manually; test/prompt-cache.test.ts compares both against the shipped code):
//   buildBlocksNew  <- index.ts buildPromptBlocks (the layout the provider ships).
//   buildBlocksOld  <- buildPromptBlocks of commit 99cf8ca with the PI_POC_CACHE_CONTROL branch
//                      removed: one text block per label and per content item. It is the control
//                      arm of the 12-parallel-result turn. test/fixtures/prompt-blocks-baseline.json
//                      holds the recorded output of that code, and the test compares this mirror
//                      against it scenario by scenario, so the control is the old code's output and
//                      not a hand-built imitation.
//   toSdkToolName / contentToText <- the helpers of the same names in index.ts.

export function toSdkToolName(name, customToolNameToSdk) {
  if (!name) return "";
  if (customToolNameToSdk) {
    const mapped = customToolNameToSdk.get(name) ?? customToolNameToSdk.get(name.toLowerCase());
    if (mapped) return mapped;
  }
  return name;
}

export function contentToText(content, customToolNameToSdk) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block.type === "text") return block.text ?? "";
      if (block.type === "thinking") return block.thinking ?? "";
      if (block.type === "toolCall") {
        const args = block.arguments ? JSON.stringify(block.arguments) : "{}";
        const toolName = toSdkToolName(block.name, customToolNameToSdk);
        return `Historical tool call (non-executable): ${toolName} args=${args}`;
      }
      return `[${block.type}]`;
    })
    .join("\n");
}

const imageBlock = (image) => ({
  type: "image",
  source: { type: "base64", media_type: image.mimeType, data: image.data },
});

export function buildBlocksOld(context, customToolNameToSdk, toolWatchNote) {
  const blocks = [];
  const pushText = (text) => {
    blocks.push({ type: "text", text });
  };
  const pushPrefix = (label) => {
    pushText(`${blocks.length ? "\n\n" : ""}${label}\n`);
  };
  const appendContentBlocks = (content) => {
    if (typeof content === "string") {
      if (content.length > 0) {
        pushText(content);
        return content.trim().length > 0;
      }
      return false;
    }
    if (!Array.isArray(content)) return false;
    let hasText = false;
    for (const block of content) {
      if (block.type === "text") {
        const text = block.text ?? "";
        if (text.trim().length > 0) hasText = true;
        pushText(text);
        continue;
      }
      if (block.type === "image") {
        blocks.push(imageBlock(block));
        continue;
      }
      pushText(`[${block.type}]`);
    }
    return hasText;
  };

  for (const message of context.messages) {
    if (message.role === "user") {
      pushPrefix("USER:");
      if (!appendContentBlocks(message.content)) pushText("(see attached image)");
      continue;
    }
    if (message.role === "assistant") {
      pushPrefix("ASSISTANT:");
      const text = contentToText(message.content, customToolNameToSdk);
      if (text.length > 0) pushText(text);
      continue;
    }
    if (message.role === "toolResult") {
      pushPrefix(`TOOL RESULT (historical ${toSdkToolName(message.toolName, customToolNameToSdk)}, id=${message.toolCallId}):`);
      if (!appendContentBlocks(message.content)) pushText("(see attached image)");
    }
  }

  if (toolWatchNote && toolWatchNote.trim().length > 0) {
    pushPrefix("RECOVERED TOOL RESULTS:");
    pushText(toolWatchNote.trim());
  }
  if (!blocks.length) return [{ type: "text", text: "" }];
  return blocks;
}

export function buildBlocksNew(context, customToolNameToSdk, toolWatchNote) {
  const blocks = [];
  let inRun = false;
  let run = "";
  let started = false;

  const flushRun = () => {
    if (run.length === 0) return;
    blocks.push({ type: "text", text: run });
    run = "";
  };
  const pushText = (text) => {
    if (inRun) {
      run += text;
      return;
    }
    blocks.push({ type: "text", text });
  };
  const pushImage = (image) => {
    flushRun();
    blocks.push(imageBlock(image));
  };
  const pushPrefix = (label) => {
    const prefix = `${started ? "\n\n" : ""}${label}\n`;
    started = true;
    pushText(prefix);
  };
  const appendContentBlocks = (content) => {
    if (typeof content === "string") {
      if (content.length > 0) {
        pushText(content);
        return content.trim().length > 0;
      }
      return false;
    }
    if (!Array.isArray(content)) return false;
    let hasText = false;
    for (const block of content) {
      if (block.type === "text") {
        const text = block.text ?? "";
        if (text.trim().length > 0) hasText = true;
        pushText(text);
        continue;
      }
      if (block.type === "image") {
        pushImage(block);
        continue;
      }
      pushText(`[${block.type}]`);
    }
    return hasText;
  };

  for (const message of context.messages) {
    if (message.role === "user") {
      flushRun();
      inRun = false;
      pushPrefix("USER:");
      if (!appendContentBlocks(message.content)) pushText("(see attached image)");
      continue;
    }
    if (message.role === "assistant") {
      flushRun();
      inRun = true;
      pushPrefix("ASSISTANT:");
      const text = contentToText(message.content, customToolNameToSdk);
      if (text.length > 0) pushText(text);
      continue;
    }
    if (message.role === "toolResult") {
      inRun = true;
      pushPrefix(`TOOL RESULT (historical ${toSdkToolName(message.toolName, customToolNameToSdk)}, id=${message.toolCallId}):`);
      if (!appendContentBlocks(message.content)) pushText("(see attached image)");
    }
  }

  flushRun();
  inRun = false;

  if (toolWatchNote && toolWatchNote.trim().length > 0) {
    pushPrefix("RECOVERED TOOL RESULTS:");
    pushText(toolWatchNote.trim());
  }
  if (!blocks.length) return [{ type: "text", text: "" }];
  return blocks;
}

// --- the three history shapes of section H ----------------------------------------------------
// No text block may start with "/": when the last block of the prompt does, the CLI drops its Environment and
// model reminders (observed 2026-10-07), the cache prefix changes, and the arm would measure that instead of
// the layout.
// Synthetic and deterministic (no randomness), so the same text goes to every arm and only the layout
// and the model differ. All of the padding is in the conversation; the system prompt stays small, so a
// request that misses the conversation still reads (almost) nothing and the 0.9 rule can tell the arms
// apart.
export const PARALLEL_RESULTS = 12;
const PARAGRAPH_WORDS = [
  "report", "module", "buffer", "stream", "config", "result", "token", "branch", "commit", "parser",
  "render", "cache", "index", "query", "socket", "thread", "signal", "vector", "kernel", "schema",
  "append", "filter", "update", "select", "import", "export", "handle", "target", "source", "output",
  "window", "plugin", "reader", "writer", "logger", "client", "server", "header", "layout", "string",
  "series", "object", "method", "return", "number", "length", "offset", "memory", "device", "driver",
  "script", "binary", "ticket", "review", "design", "metric", "sample", "record", "status", "domain",
  "bridge", "anchor", "marker", "policy",
];

function filler(seed, chars) {
  let x = seed >>> 0;
  const out = [];
  let length = 0;
  while (length < chars) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const word = PARAGRAPH_WORDS[x >>> 26];
    out.push(word);
    length += word.length + 1;
  }
  return out.join(" ").slice(0, chars);
}

const REPLY_OK = "Reply with the single word OK.";

export function hTurnContexts(parallel = PARALLEL_RESULTS) {
  const user = (text, stamp) => ({ role: "user", content: text, timestamp: stamp });
  const calls = Array.from({ length: parallel }, (_, i) => ({
    type: "toolCall",
    id: `call_${String(i).padStart(2, "0")}`,
    name: "read",
    arguments: { path: `src/module-${String(i).padStart(2, "0")}.ts` },
  }));
  const results = calls.map((call, i) => ({
    role: "toolResult",
    toolCallId: call.id,
    toolName: "read",
    content: [
      { type: "text", text: `${call.arguments.path}\n${filler(1000 + i, 3200)}${i === parallel - 1 ? `\n${REPLY_OK}` : ""}` },
    ],
    isError: false,
    timestamp: 10 + i,
  }));
  const first = [user(`Review the following notes and answer briefly.\n\n${filler(7, 20000)}\n\n${REPLY_OK}`, 1)];
  const second = [
    ...first,
    { role: "assistant", content: [{ type: "text", text: "Reading the modules in parallel." }, ...calls], timestamp: 5 },
    ...results,
  ];
  const third = [
    ...second,
    { role: "assistant", content: [{ type: "text", text: filler(31, 1800) }], timestamp: 40 },
    user(`Thanks. A follow-up about the same modules.\n\n${filler(53, 2600)}\n\n${REPLY_OK}`, 41),
  ];
  return [first, second, third].map((messages) => ({ messages }));
}

// The unmeasured request sent first in every arm. One user message, so both layouts give it the same two
// blocks. Its first content block starts differently from turn 1's ("Review the following notes..."), so a
// breakpoint of turn 1 can never find the warm-up's cache entry; the filler is a different seed. The size
// (about 14,000 characters, a little over 2,000 tokens of the 4.6 tokenizer by the ratio of the 2026-10-07
// billed turn 1, an inference) is meant to be above the cache minimum, so that the warm-up does write.
export const WARMUP_CHARS = 14000;

export function hWarmupContext() {
  return {
    messages: [
      {
        role: "user",
        content: `Warm-up request. A separate set of notes follows; it has nothing to do with the later requests.\n\n${filler(11, WARMUP_CHARS)}\n\n${REPLY_OK}`,
        timestamp: 0,
      },
    ],
  };
}

// --- the judgement of section H ---------------------------------------------------------------
// One rule for every model: the turn read at least `ratio` of what the previous turn had cached
// (read + write). Turn objects carry { cacheRead, cacheWrite }. The rule compares adjacent measured
// turns only; the warm-up is not part of a series, so it changes nothing here.
export const INCREMENTAL_READ_RATIO = 0.9;

export function incrementalRead(prev, cur, ratio = INCREMENTAL_READ_RATIO) {
  const prevTotal = prev.cacheRead + prev.cacheWrite;
  return prevTotal > 0 && cur.cacheRead >= ratio * prevTotal;
}

export function incrementalReads(turns, ratio = INCREMENTAL_READ_RATIO) {
  return turns.slice(1).map((cur, i) => incrementalRead(turns[i], cur, ratio));
}

// The H run of 2026-10-07 03:04 UTC (SDK 0.3.286, CLI 2.1.286, section H as it was before the warm-up
// existed), from result.usage. Turn 1 of the shipped 4.6 arm is 28 tokens shorter than turn 1 of the
// pre-change 4.6 arm (3321 against 3349 in input + read + write), the turn 1 of both arms being the
// same request apart from the nonce, and turn 2 of that arm then read nothing.
const RUN_OF_03_04 = {
  shipped46: [
    { input: 3, cacheRead: 0, cacheWrite: 3318 },
    { input: 3, cacheRead: 0, cacheWrite: 9467 },
    { input: 3, cacheRead: 9467, cacheWrite: 664 },
  ],
  preChange46: [
    { input: 3, cacheRead: 0, cacheWrite: 3346 },
    { input: 3, cacheRead: 0, cacheWrite: 9468 },
    { input: 3, cacheRead: 9468, cacheWrite: 664 },
  ],
  shipped55: [
    { input: 2, cacheRead: 0, cacheWrite: 5112 },
    { input: 2, cacheRead: 0, cacheWrite: 14675 },
    { input: 2, cacheRead: 0, cacheWrite: 15724 },
  ],
};

// Billed 3-turn measurements of 2026-10-07 (SDK 0.3.286, CLI 2.1.286, synthetic history), re-labelled
// turn 1..3. expected[i] is what incrementalRead() must say about turn i+2. None of them had a warm-up, and
// the first three carry no `input` (only cacheRead and cacheWrite were noted); the rule uses those two only.
// The series of the 03:04 run are the rule's output, not section H's verdict: with the turn-1 precondition
// below, H reports the two 4.6 series as INCONCLUSIVE and not as a layout failure.
export const RECORDED_SERIES = [
  {
    name: "sonnet-4-6, history flattened into one message",
    turns: [
      { cacheRead: 0, cacheWrite: 5899 },
      { cacheRead: 5899, cacheWrite: 1274 },
      { cacheRead: 7173, cacheWrite: 1274 },
    ],
    expected: [true, true],
  },
  {
    name: "sonnet-5-5, history flattened into one message",
    turns: [
      { cacheRead: 0, cacheWrite: 8246 },
      { cacheRead: 3177, cacheWrite: 7365 },
      { cacheRead: 3177, cacheWrite: 9661 },
    ],
    expected: [false, false],
  },
  {
    name: "sonnet-5-5, one resident streaming session",
    turns: [
      { cacheRead: 0, cacheWrite: 7376 },
      { cacheRead: 7139, cacheWrite: 3896 },
      { cacheRead: 11035, cacheWrite: 3664 },
    ],
    expected: [true, true],
  },
  {
    name: "sonnet-4-6, shipped layout, H run of 03:04 UTC (no warm-up, turn 1 28 tokens short)",
    turns: RUN_OF_03_04.shipped46,
    expected: [false, true],
  },
  {
    name: "sonnet-4-6, pre-change layout, H run of 03:04 UTC (no warm-up)",
    turns: RUN_OF_03_04.preChange46,
    expected: [false, true],
  },
  {
    name: "sonnet-5-5, shipped layout, H run of 03:04 UTC (no warm-up)",
    turns: RUN_OF_03_04.shipped55,
    expected: [false, false],
  },
];

// --- the turn-1 precondition of section H -----------------------------------------------------
// The shipped and the pre-change sonnet-4-6 arm send the same turn-1 request (identical blocks, model and
// options) except for the nonce in the system prompt: `verify-h-46-new-<12 hex>` against
// `verify-h-46-old-<12 hex>`. Their turn-1 token totals (input + read + write) can therefore differ only by
// how the nonce is tokenized. The two strings share `verify-h-46-` and differ in the last 16 characters
// (`new-` or `old-`, then 12 hex digits); n characters become between 1 and n tokens, so the two token counts
// differ by at most 16 - 1 = 15. UNVERIFIED: that no token spans the `-` in front of `new` / `old` (no tokenizer
// is available offline); if one does, this bound is not shown. A larger difference means the two turn 1 requests were not the same request, and a turn 2 that reads nothing
// may then be a prefix that turn 1 never wrote and not the layout.
export const TURN1_TOTAL_TOLERANCE = 15;

export const turnTotal = (turn) => (turn.input ?? 0) + turn.cacheRead + turn.cacheWrite;

export function turn1Agrees(a, b, tolerance = TURN1_TOTAL_TOLERANCE) {
  return Math.abs(turnTotal(a) - turnTotal(b)) <= tolerance;
}

// Totals of the two 4.6 arms of the 03:04 run, turn by turn. Turn 1 is the observation the precondition is
// for (28 tokens apart). Turns 2 and 3 are not the same request (two layouts of the same text) and are no
// test of the bound; they only show how far apart the totals sat once the history was longer (1 token), a
// consistency sample that already contains the nonce difference.
export const RECORDED_TURN_TOTAL_PAIRS = [
  { name: "turn 1, shipped against pre-change layout", a: RUN_OF_03_04.shipped46[0], b: RUN_OF_03_04.preChange46[0], agree: false },
  { name: "turn 2, shipped against pre-change layout", a: RUN_OF_03_04.shipped46[1], b: RUN_OF_03_04.preChange46[1], agree: true },
  { name: "turn 3, shipped against pre-change layout", a: RUN_OF_03_04.shipped46[2], b: RUN_OF_03_04.preChange46[2], agree: true },
];
