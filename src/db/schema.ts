import { sql } from "drizzle-orm";
import {
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  halfvec,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

import { EMBEDDING_DIMENSIONS } from "../lib/ai/types";
import type { SavedAnswer } from "@/lib/ask/store-types";
import type { Break, Footnote, Heading, Span } from "@/lib/bible/types";
import type { SiteSettings } from "@/lib/site-settings";

// Drizzle schema: the tables of the data model in docs/spec.md. After changing
// it, generate a migration with `pnpm db:generate`.

// "local": the text is stored in `verse`. "api": fetched per request from a
// licensed provider and never stored in bulk.
export const translationProvider = pgEnum("translation_provider", ["local", "api"]);

export const translation = pgTable("translation", {
  // Lowercase slug, e.g. "bsb".
  id: text().primaryKey(),
  name: text().notNull(),
  abbrev: text().notNull(),
  license: text().notNull(),
  // Shown wherever the text appears.
  attribution: text().notNull(),
  sourceUrl: text("source_url").notNull(),
  provider: translationProvider().notNull().default("local"),
});

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const verse = pgTable(
  "verse",
  {
    translationId: text("translation_id")
      .notNull()
      .references(() => translation.id, { onDelete: "cascade" }),
    // Canonical BBCCCVVV id, shared across translations; see src/lib/bible/verse-id.ts.
    verseId: integer("verse_id").notNull(),
    // Plain text; lines are separated by "\n".
    text: text().notNull(),
    headings: jsonb().$type<Heading[]>().notNull().default([]),
    footnotes: jsonb().$type<Footnote[]>().notNull().default([]),
    // Paragraph and line starts, and red-letter spans, as offsets into `text`.
    breaks: jsonb().$type<Break[]>().notNull().default([]),
    wordsOfJesus: jsonb("words_of_jesus").$type<Span[]>().notNull().default([]),
    // What keyword search matches (src/lib/bible/search.ts): the verse's words
    // at weight A and the words of its headings, psalm titles included, at
    // weight B. Kept up to date by Postgres; never written or read as a value.
    search: tsvector().generatedAlwaysAs(
      sql`setweight(to_tsvector('english'::regconfig, "text"), 'A') || setweight(jsonb_to_tsvector('english'::regconfig, jsonb_path_query_array("headings", '$[*].text'), '["string"]'), 'B')`,
    ),
  },
  (table) => [
    primaryKey({ columns: [table.translationId, table.verseId] }),
    index("verse_verse_id_idx").on(table.verseId),
    index("verse_search_idx").using("gin", table.search),
  ],
);

// Where commentary comes from. "study_notes" are a study Bible's notes, shown
// under their own heading.
export const commentaryKind = pgEnum("commentary_kind", ["commentary", "study_notes"]);

// One row per commentary or set of study notes; every `commentary_entry`
// carries its license and attribution through it.
export const commentarySource = pgTable("commentary_source", {
  // Lowercase slug, e.g. "matthew-henry".
  id: text().primaryKey(),
  name: text().notNull(),
  kind: commentaryKind().notNull(),
  license: text().notNull(),
  // Shown wherever the text appears.
  attribution: text().notNull(),
  sourceUrl: text("source_url").notNull(),
  // Display order.
  position: integer().notNull().default(0),
});

// What a source says about an inclusive range of verse ids: a verse, a
// section, a whole chapter (its introduction) or a whole book. One row per
// source and range.
export const commentaryEntry = pgTable(
  "commentary_entry",
  {
    sourceId: text("source_id")
      .notNull()
      .references(() => commentarySource.id, { onDelete: "cascade" }),
    verseStart: integer("verse_start").notNull(),
    verseEnd: integer("verse_end").notNull(),
    // Sanitized at import to the tags of src/lib/study/html.ts, and passed
    // through renderStudyHtml() again before it is printed.
    html: text().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceId, table.verseStart, table.verseEnd] }),
    index("commentary_entry_verse_start_idx").on(table.verseStart),
  ],
);

// A cross reference from one verse to a verse or range, with the votes
// OpenBible.info's readers gave it. Its license and attribution are
// CROSS_REFERENCES in src/lib/study/sources.ts.
export const crossRef = pgTable(
  "cross_ref",
  {
    fromVerse: integer("from_verse").notNull(),
    toStart: integer("to_start").notNull(),
    toEnd: integer("to_end").notNull(),
    votes: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.fromVerse, table.toStart, table.toEnd] })],
);

// "owner": the install's one writer (at most one; see user_single_owner_idx).
// "member": another signed-in writer, made by accepting an invite on a hosted
// install; see docs/social-sign-in.md.
export const userRole = pgEnum("user_role", ["owner", "member"]);

export const user = pgTable(
  "user",
  {
    id: uuid().primaryKey().defaultRandom(),
    // Lowercase; see normalizeEmail in src/lib/settings/validate.ts.
    email: text().notNull().unique(),
    // What another user types, exactly, to share something with them. Stable:
    // nothing in the app changes it. Made up unless one was chosen (an invite's,
    // or the site's at setup), and never from the email address.
    handle: text()
      .notNull()
      .unique()
      .default(sql`'u' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)`),
    // An Argon2id hash in PHC format (src/lib/auth/password.ts). Never the
    // password. Null for a user who signs in only through a verified identity
    // (`user_identity`), and so has no password to check.
    passwordHash: text("password_hash"),
    role: userRole().notNull().default("owner"),
    // A session is valid only while it carries this number; raising it signs
    // out every session (done when the password is reset).
    sessionVersion: integer("session_version").notNull().default(1),
    // Mobile password enrollment only. Existing owner/social flows are independent.
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Set to turn the user away: selah.resolve_identity() no longer maps any
    // of their identities to them, on the next request, whatever their token.
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
  },
  (table) => [
    // At most one owner, enforced by the database: of two setup requests
    // racing each other, the second insert fails.
    uniqueIndex("user_single_owner_idx").on(table.role).where(sql`${table.role} = 'owner'`),
    // As handleError in src/lib/settings/validate.ts has it.
    check("user_handle_format", sql`${table.handle} ~ '^[a-z0-9](-?[a-z0-9]){0,29}$' and length(${table.handle}) <= 30`),
  ],
);

// Which verified sign-in identity is which user: who vouches for it (its
// token's exact issuer) and the subject they vouch for (its `sub`). Written by
// selah.accept_invite(), always for a new user, and by the migrating role:
// never found or created by matching an email address. The app's login role
// reads it only through selah.resolve_identity() and selah.resolve_session();
// see docs/authorization.md.
export const userIdentity = pgTable(
  "user_identity",
  {
    provider: text().notNull(),
    subject: text().notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.subject] }),
    // One identity per provider per user.
    uniqueIndex("user_identity_provider_user_idx").on(table.provider, table.userId),
    check("user_identity_not_blank", sql`${table.provider} <> '' and ${table.subject} <> ''`),
  ],
);

// An operator's invitation to one person to have an account: it works once,
// until it expires, for the one sign-in account that the named provider says
// has that email address. Accepting it makes a new user and nothing else; it
// never finds one. Written by the migrating role, accepted by
// selah.accept_invite(), read by no one else; see docs/social-sign-in.md.
export const invite = pgTable(
  "invite",
  {
    id: uuid().primaryKey().defaultRandom(),
    // SHA-256 of the code in the link, as hex. Never the code.
    codeHash: text("code_hash").notNull().unique(),
    // Whose identities may accept it: the exact token issuer, and the social
    // provider the person signs in with there ("google", "github").
    issuer: text().notNull(),
    provider: text().notNull(),
    // Lowercase; see normalizeEmail in src/lib/settings/validate.ts.
    email: text().notNull(),
    // What the new user will be.
    role: userRole().notNull(),
    // The new user's handle; one is made up when null.
    handle: text(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: uuid("accepted_by").references(() => user.id, { onDelete: "set null" }),
    // An owner's recovery link: the existing owner whose identity accepting
    // it replaces (`pnpm pilot recover-owner`), rather than a new user. Gone
    // with them (drizzle/0019_owner_recovery.sql).
    rebindUser: uuid("rebind_user").references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [
    // One invite at a time that could still be accepted.
    uniqueIndex("invite_open_idx")
      .on(table.issuer, table.provider, table.email)
      .where(sql`${table.acceptedAt} is null and ${table.revokedAt} is null`),
    // One owner's setup link at a time, whoever it is for: a new one replaces
    // the last (drizzle/0018_first_owner_link.sql).
    uniqueIndex("invite_open_owner_idx")
      .on(table.role)
      .where(sql`${table.role} = 'owner' and ${table.acceptedAt} is null and ${table.revokedAt} is null`),
    check("invite_code_hash", sql`${table.codeHash} ~ '^[0-9a-f]{64}$'`),
    check("invite_not_blank", sql`${table.issuer} <> '' and ${table.provider} <> '' and ${table.email} <> ''`),
    check("invite_email_lowercase", sql`${table.email} = lower(${table.email})`),
    check("invite_handle_format", sql`${table.handle} ~ '^[a-z0-9](-?[a-z0-9]){0,29}$' and length(${table.handle}) <= 30`),
    // Only an owner's link recovers, and it keeps the owner's handle.
    check("invite_rebind_owner", sql`${table.rebindUser} is null or (${table.role} = 'owner' and ${table.handle} is null)`),
  ],
);

// Sign-in sessions that were signed out of: a session's id, as its issuer's
// tokens carry it. A token of one is good until it expires to anyone who only
// checks its signature; selah.resolve_session() turns it away at once. Written
// by selah.end_session(), read by no viewer.
export const endedSession = pgTable(
  "ended_session",
  {
    issuer: text().notNull(),
    sessionId: uuid("session_id").notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.issuer, table.sessionId] })],
);

// What was done to who may have an account, and by whom: one row for each
// invite made or revoked, account disabled or enabled, and owner recovered,
// written in the same transaction as the change itself by triggers on
// `invite` and `user` and by selah.accept_invite()
// (drizzle/0020_admin_events.sql). It names accounts and invites by id only:
// never an email, a code or its hash, an identity's subject or a request.
// No app role may read or write it; an operator reviews it with the migrating
// login (docs/social-sign-in.md, "Administration events"). Its ids are not
// foreign keys, so an event outlives what it names.
export const adminEvent = pgTable(
  "admin_event",
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    event: text().notNull(),
    // "site_owner" or "member": the signed-in viewer (actor_user), in the
    // browser. "link_holder": who signed in with an owner's recovery link,
    // being that owner (actor_user). "operator": the migrating login, with
    // no Selah account.
    actorKind: text("actor_kind").notNull(),
    actorUser: uuid("actor_user"),
    // The database login the change was made through (its session_user).
    dbLogin: text("db_login")
      .notNull()
      .default(sql`session_user`),
    targetUser: uuid("target_user"),
    targetInvite: uuid("target_invite"),
  },
  (table) => [
    index("admin_event_occurred_idx").on(table.occurredAt),
    check(
      "admin_event_event",
      sql`${table.event} in ('invite_created', 'owner_link_created', 'recovery_link_created', 'invite_revoked', 'account_disabled', 'account_enabled', 'owner_recovered')`,
    ),
    check(
      "admin_event_actor",
      sql`(${table.actorKind} = 'operator' and ${table.actorUser} is null) or (${table.actorKind} in ('site_owner', 'member', 'link_holder') and ${table.actorUser} is not null)`,
    ),
    check("admin_event_target", sql`${table.targetUser} is not null or ${table.targetInvite} is not null`),
  ],
);

// One row, id 1: the install's settings.
export const site = pgTable(
  "site",
  {
    id: integer().primaryKey().default(1),
    title: text().notNull(),
    // The writer's short name, e.g. "matt"; lowercase letters, digits and hyphens.
    handle: text().notNull(),
    defaultTranslationId: text("default_translation_id")
      .notNull()
      .references(() => translation.id),
    // Everything else, including the AI API keys (encrypted; see src/lib/site-settings.ts).
    settings: jsonb().$type<SiteSettings>().notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("site_single_row", sql`${table.id} = 1`)],
);

// Magic-link sign-in tokens (Auth.js). `token` is a hash; the token itself is
// only ever in the emailed link.
export const verificationToken = pgTable(
  "verification_token",
  {
    identifier: text().notNull(),
    token: text().notNull(),
    expires: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.identifier, table.token] })],
);

export const bootStepStatus = pgEnum("boot_step_status", [
  "pending",
  "running",
  "done",
  "failed",
]);

// Progress of the first-boot steps (src/lib/first-boot), one row per step, so
// the app can show what is loading or what failed, and a restart can skip
// what is already done.
export const bootStep = pgTable("boot_step", {
  id: text().primaryKey(),
  position: integer().notNull(),
  title: text().notNull(),
  status: bootStepStatus().notNull().default("pending"),
  // What the step loads, e.g. a pinned checksum. A done step runs again when this changes.
  version: text().notNull(),
  // Why it failed and how to retry; shown to whoever opens the site.
  message: text(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  // Touched while the step runs, so a step whose process died can be told from one still working.
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
});

// What kind of thing an item is; see "Feed item types" in docs/spec.md.
export const itemKind = pgEnum("item_kind", ["highlight", "reflection", "note"]);

// Who can see an item. "unlisted" is reachable by its link but not listed.
export const itemVisibility = pgEnum("item_visibility", ["private", "unlisted", "public"]);

// Everything the owner makes: highlights, reflections and notes share this
// table, and each is anchored to verses through `item_passage`. Read and
// written through src/lib/items.
export const item = pgTable(
  "item",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: itemKind().notNull(),
    // A reflection's optional title.
    title: text(),
    // The body of a reflection or a note. A reflection's passage cards are
    // written in it; see src/lib/items/cards.ts.
    markdown: text(),
    // A highlight's optional one-line note.
    note: text(),
    // A highlight's color: an id from the palette in src/lib/items/palette.ts.
    color: text(),
    visibility: itemVisibility().notNull().default("private"),
    // When it was published or shared; null while it is private. Written
    // with `visibility`, by setVisibility in src/lib/items/queries.ts.
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Which save of the editor wrote the text that is here: a token the
    // editor made for it (src/components/editor/use-autosave.ts), or null for
    // text written any other way. A save names the tokens it builds on and is
    // refused when the text here is from another one, so one tab or device
    // never silently writes over what another saved. Publishing leaves it.
    saveToken: text("save_token"),
    // What the owner's search matches (src/lib/items/search.ts): the title at
    // weight A, the note and the Markdown at weight B. Kept up to date by
    // Postgres; never written or read as a value.
    search: tsvector().generatedAlwaysAs(
      sql`setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || setweight(to_tsvector('english'::regconfig, coalesce("note", '') || ' ' || coalesce("markdown", '')), 'B')`,
    ),
  },
  (table) => [
    // The owner's items of one kind, newest first: "My highlights".
    index("item_owner_kind_created_idx").on(table.ownerId, table.kind, table.createdAt.desc()),
    index("item_search_idx").using("gin", table.search),
    check("item_highlight_has_color", sql`${table.kind} <> 'highlight' or ${table.color} is not null`),
    // What item_share's foreign key points at, so a share names the item's
    // real owner.
    unique("item_id_owner_key").on(table.id, table.ownerId),
    // A draft is private, and what is not private has the date it was
    // published: the public site can trust either column.
    check(
      "item_published_unless_private",
      sql`(${table.visibility} = 'private') = (${table.publishedAt} is null)`,
    ),
  ],
);

// A read-only share of one item with one signed-in user, separate from
// `visibility`. It gives its recipient nothing yet: no policy reads it for
// `item` (drizzle/0014_sharing.sql). Only the owner can grant or revoke, with
// selah.grant_share() and selah.revoke_share(); `owner_id` is the item's, enforced by the
// foreign key on (item_id, owner_id).
export const itemShare = pgTable(
  "item_share",
  {
    itemId: uuid("item_id").notNull(),
    ownerId: uuid("owner_id").notNull(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.recipientId] }),
    foreignKey({
      name: "item_share_item_owner_fk",
      columns: [table.itemId, table.ownerId],
      foreignColumns: [item.id, item.ownerId],
    }).onDelete("cascade"),
    check("item_share_not_self", sql`${table.recipientId} <> ${table.ownerId}`),
    // What is shared with a user.
    index("item_share_recipient_idx").on(table.recipientId),
  ],
);

// The passage index for every item kind: one row per inclusive range of
// verse ids the item is on. A highlight of verses that are not next to each
// other has one row per run of verses.
export const itemPassage = pgTable(
  "item_passage",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "cascade" }),
    verseStart: integer("verse_start").notNull(),
    verseEnd: integer("verse_end").notNull(),
    // The translation the passage was read in when the item was made. The
    // item is on the verses, whichever translation shows them.
    translationId: text("translation_id").references(() => translation.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.verseStart, table.verseEnd] }),
    check("item_passage_range", sql`${table.verseStart} <= ${table.verseEnd}`),
    // "Everything on Romans 8": ranges that overlap a range. Queries must use
    // the same expression; see overlapsPassage in src/lib/items/queries.ts.
    index("item_passage_range_idx").using(
      "gist",
      sql`int4range(${table.verseStart}, ${table.verseEnd}, '[]')`,
    ),
  ],
);

// The owner's tags. `slug` is what makes two spellings the same tag and what
// a URL carries; `name` is the tag as it was first typed. See
// src/lib/items/tags.ts.
export const tag = pgTable(
  "tag",
  {
    id: uuid().primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slug: text().notNull(),
    name: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("tag_owner_slug_idx").on(table.ownerId, table.slug)],
);

// The tags on an item, of any kind.
export const itemTag = pgTable(
  "item_tag",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tag.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.tagId] }),
    // The items with a tag.
    index("item_tag_tag_idx").on(table.tagId),
  ],
);

// One verse window of a translation as a vector, for meaning search and
// related passages. A window is a few verses of one chapter (see
// src/lib/embeddings/windows.ts); `verse_start` and `verse_end` are the
// verses it covers, so a match maps back to a passage. Computed on each
// install (`pnpm embed:bible`), never committed or mirrored. Stored at half
// precision (pgvector's halfvec, drizzle/0022): two bytes a dimension put three
// vectors on an 8 KB index page instead of one, which keeps the index of two
// whole translations small enough for a small hosted database, and moves a
// cosine distance by less than 1e-4. The query vector is cast to halfvec too.
export const passageEmbedding = pgTable(
  "passage_embedding",
  {
    // Which model made the vector: vectors of two models cannot be compared.
    model: text().notNull(),
    translationId: text("translation_id")
      .notNull()
      .references(() => translation.id, { onDelete: "cascade" }),
    verseStart: integer("verse_start").notNull(),
    verseEnd: integer("verse_end").notNull(),
    // Of the text embedded: a window whose verses changed is embedded again.
    textHash: text("text_hash").notNull(),
    embedding: halfvec({ dimensions: EMBEDDING_DIMENSIONS }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.model, table.translationId, table.verseStart, table.verseEnd] }),
    check("passage_embedding_range", sql`${table.verseStart} <= ${table.verseEnd}`),
    index("passage_embedding_vector_idx").using("hnsw", table.embedding.op("halfvec_cosine_ops")),
  ],
);

// A reflection or a note as a vector (a highlight has none). One owner's items
// are few enough to compare one by one, so there is no vector index, and
// they stay full-precision vector(1024): they are few, and nothing compares
// them with a passage's vector in SQL.
export const itemEmbedding = pgTable(
  "item_embedding",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "cascade" }),
    model: text().notNull(),
    textHash: text("text_hash").notNull(),
    embedding: vector({ dimensions: EMBEDDING_DIMENSIONS }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.model] })],
);

// One row, id 1: the run that embeds the Bible and the items, so that the
// settings page can show how it is going, and two runs (the app's, a
// script's) cannot work at once. See src/lib/embeddings/job.ts.
export const embeddingJob = pgTable(
  "embedding_job",
  {
    id: integer().primaryKey().default(1),
    status: bootStepStatus().notNull(),
    model: text().notNull(),
    done: integer().notNull().default(0),
    total: integer().notNull().default(0),
    // Why it failed and how to go on; shown to the owner.
    message: text(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Touched while it runs, so a run whose process died can be told from one still working.
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    // A rate limit's wait: no run is claimed, and so nothing is sent to the
    // provider, before this. Held here so that it outlasts the request that
    // met the limit, a reload, and every other tab.
    retryAt: timestamp("retry_at", { withTimezone: true }),
    // The rate-limit backoff's level: up one for each limit met with nothing
    // saved since the last, down one after a step that saved something first.
    // The wait grows with it, and a run whose level gets too high stops.
    rateLimits: integer("rate_limits").notNull().default(0),
  },
  (table) => [check("embedding_job_single_row", sql`${table.id} = 1`)],
);

// Answers already given, so a repeat costs nothing. `key` covers the passage,
// translation, question and model (src/lib/ask/store.ts); the rest is there
// to be read.
export const askAnswer = pgTable("ask_answer", {
  key: text().primaryKey(),
  passage: text().notNull(),
  translationId: text("translation_id").notNull(),
  question: text().notNull(),
  model: text().notNull(),
  answer: jsonb().$type<SavedAnswer>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// How many questions reached the model on a day (UTC), for the daily cap.
export const askUsage = pgTable(
  "ask_usage",
  {
    day: date({ mode: "string" }).primaryKey(),
    questions: integer().notNull().default(0),
  },
  (table) => [check("ask_usage_not_negative", sql`${table.questions} >= 0`)],
);

export const mobileSession = pgTable(
  "mobile_session",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    familyId: uuid("family_id").notNull(),
    accessTokenHash: text("access_token_hash").notNull().unique(),
    refreshTokenHash: text("refresh_token_hash").notNull().unique(),
    sessionVersion: integer("session_version").notNull(),
    accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }).notNull(),
    refreshExpiresAt: timestamp("refresh_expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("mobile_session_access_token_hash_check", sql`${table.accessTokenHash} ~ '^[0-9a-f]{64}$'`),
    check("mobile_session_refresh_token_hash_check", sql`${table.refreshTokenHash} ~ '^[0-9a-f]{64}$'`),
    index("mobile_session_user_id_idx").on(table.userId),
    index("mobile_session_family_id_idx").on(table.familyId),
  ],
).enableRLS();

export const accountToken = pgTable(
  "account_token",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    purpose: text().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("account_token_purpose_check", sql`${table.purpose} IN ('verify_email', 'reset_password')`),
    check("account_token_token_hash_check", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
    index("account_token_user_id_idx").on(table.userId),
  ],
).enableRLS();

// The wire payload retains rich text and exact verse selections across iOS devices.
// Item IDs are server-generated and never taken from the mobile record key.
export const studySync = pgTable("study_sync", {
  ownerId: uuid("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  key: text("record_key").notNull(),
  version: integer().notNull(),
  mutation: uuid().notNull(),
  modified: doublePrecision().notNull(),
  payload: text(),
  itemId: uuid("item_id"),
}, (table) => [
  primaryKey({ columns: [table.ownerId, table.key] }),
  check("study_sync_version_positive", sql`${table.version} > 0`),
  unique("study_sync_item_unique").on(table.itemId),
]).enableRLS();

// A bookmark points to one accessible item OR a passage. For a selection with
// gaps, verseIds records exactly which verses were selected within the range.
export const bookmark = pgTable("bookmark", {
  ownerId: uuid("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  id: uuid().notNull().defaultRandom(),
  title: text(),
  itemId: uuid("item_id").references(() => item.id, { onDelete: "cascade" }),
  translationId: text("translation_id").references(() => translation.id),
  reference: text(),
  verseStart: integer("verse_start"),
  verseEnd: integer("verse_end"),
  verseIds: integer("verse_ids").array(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.ownerId, t.id] }),
  index("bookmark_item_idx").on(t.itemId),
  check("bookmark_target", sql`
    (${t.itemId} IS NOT NULL AND ${t.translationId} IS NULL AND ${t.reference} IS NULL
      AND ${t.verseStart} IS NULL AND ${t.verseEnd} IS NULL AND ${t.verseIds} IS NULL)
    OR (${t.itemId} IS NULL AND ${t.translationId} IS NOT NULL
      AND ${t.verseStart} IS NOT NULL AND ${t.verseEnd} IS NOT NULL
      AND ${t.verseStart} > 0 AND ${t.verseEnd} >= ${t.verseStart}
      AND (${t.verseIds} IS NULL OR (
        cardinality(${t.verseIds}) > 0 AND array_ndims(${t.verseIds}) = 1
        AND array_position(${t.verseIds}, NULL) IS NULL
        AND ${t.verseStart} = ANY(${t.verseIds}) AND ${t.verseEnd} = ANY(${t.verseIds})
        AND ${t.verseStart} <= ALL(${t.verseIds}) AND ${t.verseEnd} >= ALL(${t.verseIds}))))`),
]).enableRLS();

// One shared resume position per account, including the passage to reopen.
export const readingProgress = pgTable("reading_progress", {
  ownerId: uuid("owner_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  translationId: text("translation_id").notNull().references(() => translation.id),
  verseId: integer("verse_id").notNull(),
  reference: text().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("reading_progress_position", sql`${t.verseId} > 0 AND btrim(${t.reference}) <> ''`),
]).enableRLS();
