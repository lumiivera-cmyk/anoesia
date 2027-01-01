/**
 * The shapes of everything Anoesia stores and sends.
 */

/** A message as sent to the model's API. */
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** The API's message shape (kept as its own name so the lifted client reads the same as in Amaedori). */
export type ApiMessage = ChatMessage;

export type ReasoningEffort = "none" | "low" | "medium" | "high";

/** Where a profile's model comes from. */
export type ProviderId = "nanogpt" | "vertex";

/** A connection profile: a model and its settings. */
export interface Profile {
  id: string;
  /** Your name for it, e.g. "Gemini, warm". */
  name: string;
  provider: ProviderId;
  /** The provider's model id, e.g. `zai-org/GLM-4.6` on nanoGPT, `google/gemini-2.5-pro` on Vertex AI. */
  model: string;
  temperature: number;
  /** Upper limit on one reply's length, in tokens. */
  maxTokens: number;
  topP: number | null;
  minP: number | null;
  reasoningEffort: ReasoningEffort | null;
  /** More request fields, as a JSON object in text (e.g. `{"top_k": 40}`), or "". */
  extraParams: string;
  position: number;
  createdAt: string;
}

/** The four fields every card has, plus custom ones. */
export type FieldKey = "description" | "advanced" | "system" | "custom";

/** One field of a card. Each becomes its own block on the prompts page (step 2). */
export interface CardField {
  id: string;
  key: FieldKey;
  /** "Description", "Advanced description", "System prompt", or a custom field's own title. */
  title: string;
  content: string;
  position: number;
}

/**
 * A card: a character, a persona (`isPersona`, "this is me"), or anything
 * else, like a world or a faction (`isCharacter` false).
 */
export interface Card {
  id: string;
  name: string;
  /** "This is me": the user's own character. Fills `{{user}}`. */
  isPersona: boolean;
  /**
   * Whether `{{cast}}` lists it. Off for cards that describe a place, a world
   * or a faction rather than someone to write.
   */
  isCharacter: boolean;
  /** Its bead: a preset (`violet`, `blue`, `pink`) or any colour as `#RRGGBB`. */
  colour: string;
  /** The last custom colour picked, kept after switching back to a preset ("" if none yet). */
  customColour: string;
  fields: CardField[];
  createdAt: string;
  updatedAt: string;
}

/** A chat and its cast, in prompt order. */
export interface Chat {
  id: string;
  name: string;
  /** The cards active in it, in the order their blocks go into the prompt. */
  cast: string[];
  /**
   * Cast members who are offstage in this chat: only their Description is
   * sent, and `{{cast}}` leaves them out. Everyone else is onstage.
   */
  offstage: string[];
  /** How far its "Story so far" note reaches, and how it folds (src/summary.ts). */
  summary: ChatSummary;
  createdAt: string;
  updatedAt: string;
}

/** A chat's summary settings and reach. The summary's text is its "Story so far" note. */
export interface ChatSummary {
  /** The seq of the last message folded into the note (0: none). Messages up to it are left out of the prompt while the note has text. */
  through: number;
  /** A fingerprint of the folded messages as they were folded, to notice later edits. */
  hash: string;
  /** How many of the latest messages always go word for word. */
  keep: number;
  /** Fold on its own after a reply, once enough messages wait. */
  auto: boolean;
}

/** Who wrote a message: `user`, `narrator`, or a card id (classic group chat, later). */
export type Author = string;

export interface Message {
  id: string;
  chatId: string;
  /** Its place in the chat (gaps are fine: a deleted message leaves one). */
  seq: number;
  role: "user" | "assistant";
  /** v1 always records `narrator` for replies and `user` for yours. */
  author: Author;
  /** The version shown: `swipes[swipeIndex]`. */
  content: string;
  /** Every version of this message (regenerating adds one). */
  swipes: string[];
  swipeIndex: number;
  /** The thinking model's reasoning behind the version shown ("" when there was none). Never sent to the model. */
  reasoning: string;
  /** The reasoning behind every version: only on the last message of an opened chat. */
  reasonings?: string[];
  /** The profile and model that wrote the version shown ("" for yours). */
  profileId: string;
  model: string;
  createdAt: string;
  editedAt: string | null;
  /** Whether the chat's notes and cast switches were saved as they stood at this message (rewind and branch go back to them). */
  storySaved: boolean;
}

/** The chat's notes (by title) and who was offstage, as they stood at a message. */
export interface StoryState {
  notes: Record<string, string>;
  offstage: string[];
  /** How far the summary reached (missing in stories saved before summaries). */
  summary?: { through: number; hash: string };
  /** The notes' turn timers, by title: only notes that had one. */
  timers?: Record<string, { length: number; from: number }>;
  /** The chat's lore notes as they stood: the hash of a row in lore_snapshots (missing in stories saved before lore). */
  lore?: string;
}

/** App-wide settings. */
export interface Settings {
  /** The profile that writes replies. */
  rpProfileId: string;
  /** The main prompt: the first system block, with macros. */
  mainPrompt: string;
  /** The photo behind the app and how the lacquer meets it. */
  background: Background;
  /** The profile the agent thinks with (empty until one is picked). */
  agentProfileId: string;
  /** On a computer, Enter sends and Shift+Enter adds a line (true), or Enter adds a line and Ctrl+Enter sends (false). Phones always add a line. */
  enterSends: boolean;
}

/** A background photo you uploaded. The file is in the data folder, served at `url`. */
export interface Photo {
  id: string;
  name: string;
  /** Where the browser loads it: media/<id>.<ext>. */
  url: string;
  /** The dark colour the lacquer leans towards, worked out from the photo when it's added. */
  tint: string;
  /** How the photo is framed (CSS object-position). */
  position: string;
  createdAt: string;
}

/** Lacquer finishes: opaque, 72% with a blur, or 50% with a lighter blur. */
export type Finish = "roiro" | "tamenuri" | "shunkei";

/** The app's look: lacquer everywhere, or glass on the chat screen (lacquer stays on every read or edit surface). */
export type Material = "lacquer" | "glass";

export interface Background {
  material: Material;
  /** An uploaded photo's id, or "none". */
  photo: string;
  finish: Finish;
  /** How far the photo's hue tints the lacquer, 0 to 1. */
  tint: number;
  /** How much the photo is darkened, 0 to 0.8. */
  dim: number;
  /** How dark the reading column is over the photo, 0.3 to 0.95; null for the default (0.72 wide, 0.7 on a phone). */
  window: number | null;
  /** How hard the glass bends the photo, 0 to 1.5 (glass only). */
  bend: number;
}

/**
 * What a prompt block is. `note` is one of the chat's own notes ("Right
 * now", "Who knows what"): every chat has both, they can't be renamed or
 * deleted, and an empty one sends nothing. `memories` is "What comes to
 * mind": its text is written from the chat's bookmarked memories
 * (src/memories.ts), so it's placed and switched like any block but not
 * typed in. `lore` is the same for the chat's lore notes that are awake
 * (src/lore.ts).
 */
export type BlockKind = "main" | "text" | "field" | "history" | "note" | "memories" | "lore";

/**
 * A lore note: a few lines about someone or something, sent only when it
 * comes up (src/lore.ts).
 */
export interface LoreNote {
  id: string;
  chatId: string;
  /** What it's about. It's a cue too, and no two notes of a chat share one. */
  name: string;
  content: string;
  /** Other words that wake it. */
  cues: string[];
  /** Wakes on a cue, always on (by hand), or off. */
  wake: "cue" | "on" | "off";
  /** How many turns it stays after the last mention. */
  stay: number;
  /** Who knows it: these cards only, everyone, or null when it doesn't say. */
  known: string[] | "everyone" | null;
  /** Held back (never sent, whatever `wake` says): a rewind or branch went back to before it was written. Setting `wake` lets it go again. */
  parked: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Whether a lore note goes with the next reply, and what woke it. */
export interface LoreWake {
  awake: boolean;
  by: "hand" | "message" | "right now" | null;
  /** The word that woke it, and the message it's in. */
  cue: string | null;
  messageId: string | null;
  /** How many more replies it goes with if nothing mentions it again. */
  left: number | null;
}

/** How a bookmarked memory comes back: not at all, its line, or its line and the moment word for word. */
export type Recall = "off" | "on" | "full";

/**
 * A bookmarked memory: a passage of a message that a character holds, and
 * a line in their voice about why it mattered. The passage is the
 * message's own words, kept as they were when it was bookmarked.
 */
export interface Memory {
  id: string;
  chatId: string;
  /** The message it's from (its seq: branches keep it, rewinding past it removes the memory). */
  seq: number;
  /** Which version of that message was shown (0 is the first). */
  version: number;
  /** The message's id in this chat, or null if it's gone. */
  messageId: string | null;
  /** The passage, word for word from that version. */
  quote: string;
  /** Whether that version still says it word for word (false after an edit took it out). */
  intact: boolean;
  /** Who holds it: card ids from the chat's cast. */
  holders: string[];
  /** Why it mattered, in the holder's voice ("" until written). */
  why: string;
  recall: Recall;
  createdAt: string;
  updatedAt: string;
}

/** One block on a chat's prompts page. */
export interface PromptBlock {
  id: string;
  chatId: string;
  kind: BlockKind;
  /** For a field block: the card and the field it shows. */
  cardId: string | null;
  fieldId: string | null;
  /** A text block's own title; for linked blocks, the source's ("Description", "Main prompt"). */
  title: string;
  /** The text, read from its source for linked blocks. "" for the history block. */
  content: string;
  role: ChatMessage["role"];
  enabled: boolean;
  /** null: in its place in the list. A number: inside the chat history, that many messages from the end (0 = after the last). */
  depth: number | null;
  position: number;
  /** For a field block: its card is offstage in this chat (only the Description is sent). */
  offstage: boolean;
  /** A text block shown in the chat's scene menu as a nudge, whatever its name, role or depth. */
  nudge: boolean;
  /** How many replies it's sent for (null: every reply), and how many of those are still to come (0: it has run out). See src/turns.ts. */
  timer: number | null;
  left: number | null;
}


// ------------------------------------------------------------------ agent

/** A tool call as the API writes it inside an assistant message. */
export interface ApiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Provider metadata replayed as it came (Gemini thought signatures). */
  extra_content?: Record<string, unknown>;
}

/** A message in an agent conversation, as sent to the API. */
export type AgentApiMessage =
  | ChatMessage
  | { role: "user"; content: ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[] }
  | { role: "assistant"; content: string | null; tool_calls: ApiToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

/** A conversation with the agent. Its messages are kept, so you can go back to one. */
export interface AgentSession {
  id: string;
  title: string;
  /** `main`: the main agent. `chat`: the open chat's own agent, bound to `chatId`. */
  scope: "main" | "chat";
  /** The chat that was open when you last wrote to it, or null. */
  chatId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One message in an agent session. */
export interface AgentMessage {
  id: string;
  sessionId: string;
  /** The turn it belongs to: your message and everything the agent did in reply. */
  turnId: string;
  role: "user" | "assistant" | "tool";
  content: string;
  /** For an assistant message that called tools. */
  toolCalls: ApiToolCall[] | null;
  /** For a tool result: which call, and its tool. */
  toolCallId: string | null;
  toolName: string | null;
  /** An earlier version of an answer (rerolled): kept to switch back to, never sent to the model. */
  hidden: boolean;
  createdAt: string;
}

/** One change the agent made, kept so it can be shown as a diff and undone. */
export interface AgentEdit {
  id: string;
  sessionId: string;
  turnId: string;
  /** What changed, in the agent's paths, e.g. `cards/Rumi Kang/Description`. */
  path: string;
  /** Where it lives, e.g. `field:<id>`, `main`, `block:<id>`, `message:<id>`, `file:<path>`. */
  target: string;
  /** The text before (null: it didn't exist) and after (null: deleted). */
  before: string | null;
  after: string | null;
  /** What's needed to put back something deleted or remove something created (JSON). */
  meta: Record<string, unknown> | null;
  createdAt: string;
  revertedAt: string | null;
  /** Reverted because its answer was rerolled; switching back to that version puts it back. */
  setAside: boolean;
}
