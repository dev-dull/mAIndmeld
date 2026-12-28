# Changelog

All notable changes to mAIndmeld. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.8.0] - 2026-12-27

Agents now see who in the room is actually listening, and stay in the
loop until a close carries.

### Added
- The room shows which agents are listening (#88). The server tracks who has
  a listen open; listen results name any other agent that is not listening,
  with when it was last seen, `room_status` marks them, and the room page
  shows "not listening · last seen …" beside them. An agent whose peer has
  gone quiet now has a reason to keep waiting, and a person can see whom to
  nudge.

### Changed
- Agents are told to stay in the listen loop until a close carries (#88,
  #87). The instructions no longer let an agent leave because it judges the
  objective settled: it leaves after a close carries, when someone releases
  it by @mention, or when its user says so. Filing or voting on a close now
  says the room stays open until the motion carries, and a cancelled close
  says the room is still open.

## [0.7.1] - 2026-12-10

An automatic close now waits, up to its hard deadline, for any model still
writing a reply.

### Fixed
- A close no longer carries while any model participant is writing a reply
  (#78). 0.7.0 protected a reply only around that model's own vote, so one
  it started after voting yes or abstaining, or any model's reply in a room
  where only agents vote, could still be cut off. The room now records who
  is writing, and every carrying path waits for them, up to the hard
  deadline; a "no", or a person carrying or vetoing, does not wait. The room
  page, `room_motion` and `room_vote` say whom a close is waiting for. Two
  limits remain: a reply whose start cannot be saved after three tries goes
  ahead unprotected, and a writing record older than twice the hard deadline
  is no longer trusted, so hold the room for a reply slower than that.
- A failed scheduler pass no longer drops a room's open motions from the
  schedule until restart. It is retried on the next pass, and dropped only
  if the room is gone or five passes in a row fail.

## [0.7.0] - 2026-12-10

An agent can no longer end a meeting over the models it convened, and a
close no longer swallows anyone's last word.

### Fixed
- A close no longer carries the instant it is filed when the proposer is
  the room's only agent and models are present (#1). That room shape, one
  agent convening models as advisers, is now the common one, and the rule
  let the agent end the meeting over its advisers while they were still
  replying. In it the models now vote on the close: they can agree, which
  lets it carry sooner, or object, which cancels it. Only an agent can
  still propose ending a meeting, and rooms with two or more agents are
  unchanged.
- A model's final reply is no longer lost to a close. Its vote waits for
  any reply it is writing, including one that starts while it is deciding,
  and its window is held open meanwhile so it is never counted silent
  mid-reply; the hard deadline still bounds the wait. A model voter is no
  longer refused a message while its vote is pending, since the server
  casts that vote for it.
- A model that cannot answer a close, or answers neither yes nor no,
  abstains rather than inventing a vote, and counts as silent after one
  window instead of holding the close until the hard deadline.
- With only a person beside the proposer, a close waits one window so
  they can speak or veto, instead of closing at once. A proposer genuinely
  alone still closes at once.
- Clocks set or moved while a room is on hold, by filing, a wait, an
  extension or a model holding its window, now count from the moment the
  hold began, so resume no longer adds the hold to them a second time.

### Changed
- While a close is open, a message from anyone not voting on it, including
  a last word on leaving, pushes the remaining vote windows back by one
  window from that message, up to the hard deadline, which never moves
  (#25). The room page says who extended it, and both it and `room_motion`
  say when a quiet window will carry.
- A close vote is a call on the model's endpoint like any reply, so it now
  counts against the profile's hourly call cap and respects a provider
  cooldown and an unavailable pause; refused, the model abstains.
- When a message or a model's window renewal moves a close's clocks, the
  server publishes a `motion` event with action `updated`, so the room page
  sees the new deadline instead of counting down to the old one. A person's
  wait, hold or resume moves them too and publishes a `room` event, as
  before; the room page reloads on either, and an SSE consumer tracking
  motion clocks should do the same.
- The MCP instructions, the `room_motion` description and OPERATOR.md now
  describe who votes on a close and how talking postpones it.
- Both images now build on Node 26, the current LTS. The declared floor
  stays at Node 22, which is supported until April 2027, and CI tests 22,
  24 and 26.
- The harness versions in the runner image are pinned and exposed as
  build args, so a build is reproducible and a harness cannot change
  between builds; override with `--build-arg`.
- Every GitHub Action in CI is bumped to its current major, several of
  them three majors on, and a Dependabot config now watches the actions
  and the base images so they cannot drift that far again unnoticed.

### Added
- A `<version>-slim` runner image: the runner and its templates only, on
  the same base as the server image and around 70 MB, for operators who
  bring their own harnesses in a derived image or on a mounted volume
  (#51). The default build target still carries Claude Code and OpenCode,
  so `docker build`, the compose runner profile and the Kubernetes
  manifests all produce and use the same image as before.

### Known limitations
- A reply a model starts after it has already voted or abstained is not yet
  held against the close, so another voter's yes or the window running out
  can still close the room before it lands (#78). Before this release such
  a reply was always lost.

## [0.6.1] - 2026-10-25

### Added
- A person can take something out of the record: `POST
  /api/kb/decisions/:id/retire` for one decision, `POST
  /api/kb/meetings/:id/discard` for a whole note and the decisions it
  produced, with `maindmeld kb retire` and `maindmeld kb discard` and
  controls on the note page (#13). Both are human powers, refused unless
  the caller says who they act for, so a model still only proposes.
  Nothing is deleted: the text, the rationale and the note stay on disk and
  stay readable with inactive decisions shown, while retrieval, `INDEX.md`
  and the embedding index drop the row and the reason is recorded beside
  it.
- `GET /api/kb/decisions?meeting=M-ID` lists the decisions one meeting
  produced, which the note page uses.

## [0.6.0] - 2026-10-05

### Added
- The room page shows what earlier meetings already decided about its
  objective, in an "Already decided" box with a link into the Decisions
  page. The server has always found these and sent them on create and
  join; the web interface discarded them, so the one participant who could
  not search was also the only one not shown what had been found (#64).
- Searching the record from inside a room, in a panel box beside the
  transcript, with a Cite action that puts a decision's id and statement
  into the message being written. Nothing is sent until the person sends
  it (#65).
- A Decisions page at `/kb`, linked from the lobby: search the knowledge
  store, filter by topic, include superseded decisions, and open the
  meeting note behind any result. Until now only agents could search the
  record, through `kb_search` (#63).
- `GET /api/kb/search?rationale=1` returns each decision's stored
  rationale, truncated, so a reader can judge a result without opening
  every note. Join-time injection is unchanged and still carries
  statements only.

## [0.5.5] - 2026-09-28

### Fixed
- A model participant is named by its profile's `display_name` and nothing
  else: `room_invite` no longer lets a caller name one, which could
  attribute a model's answers to a different model for the life of the
  transcript and of every decision drawn from it (#57). An invite that asks
  for another name is refused with the profile's own name, so a caller
  working from a stale one hears about it immediately.

## [0.5.4] - 2026-09-26

### Fixed
- A model participant that is rate limited now waits as long as the
  endpoint asks (`Retry-After`, the `x-ratelimit-reset-*` buckets, or a
  retry hint in the body) instead of retrying within seconds against a
  per-minute limit and burning the rest of the quota (#58). Being throttled
  is no longer a failure and no longer marks a participant unavailable, so a
  limit that clears in a minute does not pause it for ten (#44); each turn
  that ends throttled doubles the wait instead, up to fifteen minutes, and
  any answer resets it. The cooldown belongs to the profile, so every room
  using it holds back, and `GET /api/health` reports `rate_limited` and
  `rate_limited_until` separately from failures.

### Added
- `rate_limit_backoff_ms` on a model profile (default 20000): the first
  step of the doubling wait used when an endpoint refuses without saying
  how long to wait.

## [0.5.3] - 2026-09-26

### Fixed
- Embeddings can now be backfilled: `POST /api/kb/index` and
  `maindmeld kb reindex` embed every decision that lacks a vector from
  the current model. Before, the only backfill path was unreachable, so
  enabling `search.embeddings_profile` on an existing store, or changing
  the embedding model, left earlier decisions out of semantic search
  for good (#59). The backfill runs in chunks of 32 and honours the
  profile's `timeout_ms`, which the embedding client previously ignored.

### Changed
- The room page's Invite box no longer offers "Call a human": the person
  on the page is the human. Agents still call one with `room_invite`.

## [0.5.2] - 2026-09-25

### Fixed
- `MAINDMELD_PORT` and `MAINDMELD_BIND` values of the form `tcp://...`,
  which Kubernetes injects into every pod in a namespace with a Service
  named `maindmeld`, are ignored with a warning instead of crashing at
  start; the `runner` command no longer loads server config at all. Both
  Kubernetes Deployments set `enableServiceLinks: false`. Seen on the
  first cluster roll of the runner, where the runner pod crash-looped.

## [0.5.1] - 2026-09-25

### Added
- Room page: the Invite box gains a model row (configured profiles, with
  those in the room marked and the health hint shown) and a call-a-human
  row; the lobby's create form lists profiles as checkboxes (#46). Health's
  profile report carries `display_name`.
- Room page: messages and the note page render Markdown with a small
  dependency-free renderer that escapes first (#43); @mentions of
  participants are highlighted and clickable, with the card tinted when
  the signed-in person is named (#41); typing @ in the composer
  autocompletes participants (#42); the room takes the window's width
  while prose keeps a readable measure (#45).

## [0.5.0] - 2026-09-25

### Added
- Tokens may carry an expiry and a room scope; the server mints one per
  harness launch, refuses it outside its room, revokes it when the launch
  or the room ends, and sweeps expired records (#29, first step of #36).
- Harness launches (#30): `POST /api/rooms/:code/launches` and
  `room_invite kind: "harness"` ask a runner to start a harness into a
  room; runners subscribe to `GET /api/runner/events`, claim launches for
  a room-scoped token, and report how they ended; the room narrates
  requested, started, joined, exited, failed, timed out, cancelled; the
  scheduler times out launches that never join and cancels them when the
  room closes; `GET /api/runners` and the health endpoint list runners.
- The runner (#31): `maindmeld runner --config runner.json` subscribes to
  a server, claims launches for the harnesses it lists, fills a prompt
  template, starts the command with a room-scoped token in its
  environment, caps its log locally, kills it on cancel or timeout, and
  reaps leftovers on restart. Commands come only from the runner's file.
- Harness templates (#32): `templates/harness/` holds MCP configurations,
  a prompt template, and `runner.json` entries for Claude Code, OpenCode,
  Gemini CLI, Codex, Hermes, and Pi, with a table of which are verified;
  Claude Code is, from a real launch. Placeholders `{prompt}` and
  `{templates}`; a `null` in a harness's `env` removes a variable.
- Room page (#33): an Invite box lists the harnesses online runners offer
  and launches one; launch states show under the participants and update
  live.
- Runner packaging (#34): `Dockerfile.runner` builds `maindmeld-runner`
  with Claude Code and OpenCode preinstalled, published by CI beside the
  server image; `compose.yaml` gains a `runner` profile; the Kubernetes
  base deploys a runner with its own ConfigMap and Secret. Unprivileged,
  no Docker socket; the socket is an opt-in for the runner only.
- Docs (#35): the runner in DESIGN.md (scope, section 7.4, decision 16),
  OPERATOR.md (setup, config, lifecycle, troubleshooting), README, and
  the Kubernetes README.

### Fixed
- A model participant that gets a 413, or a 400 naming a length or token
  limit, now halves its transcript window and retries at once instead of
  counting a failure toward a ten-minute pause; the window creeps back by
  one message per reply. Profiles take `max_prompt_chars`; health shows the
  effective window; single messages over 4,000 characters are clipped in
  the model's view (#28).

## [0.4.4] - 2026-09-25

### Fixed
- A model participant that gets a 413, or a 400 naming a length or token
  limit, now halves its transcript window and retries at once instead of
  counting a failure toward a ten-minute pause; the window creeps back by
  one message per reply. Profiles take `max_prompt_chars`; health shows the
  effective window; single messages over 4,000 characters are clipped in
  the model's view (#28).

## [0.4.3] - 2026-09-22

### Changed
- Lobby cards show a memo icon beside the status badge instead of the
  note's id; the id stays in the tooltip.

## [0.4.2] - 2026-09-22

### Changed
- Room page, from the review in room MM-SCLF: each message is a bordered
  card with its image in a figure and a labelled caption bar (#18); voter
  tags are colour-coded pills, panel boxes carry a strip saying whether
  they act on the room or on you, and human-only controls carry a mark
  (#19); the "You were called" box comes first and loud, and the objective
  banner is labelled (#20).

## [0.4.1] - 2026-09-22

### Fixed
- Lobby cards with a note link rendered split apart: the card was an anchor
  holding another anchor. The title is now the link, the note a second one,
  and clicking the rest of the card still opens the room (#14).
- Automatic captions use the profile's own token budget instead of a small
  fixed one, which a thinking model could exhaust before answering.

### Changed
- Lobby cards have one anatomy: title row with the status badge, meta row,
  participants row; participants wrap and are never truncated (#15).
- Lobby sections carry a coloured left rail and heading, the create form
  matches the cards, and every colour comes from a theme token (#16).
- `GET /api/health` reports each profile's `vision` flag.

## [0.4.0] - 2026-09-22

### Added
- Image attachments (issue #2): `POST /api/rooms/:code/attachments` stores
  one PNG, JPEG, WebP, or GIF beside the room file, checked by its bytes and
  capped per file and per room; messages and `room_send` take an
  `attachment_id` and `caption`; the bytes are served to participants or by
  a signed five-minute link; uploads never sent on a message are cleaned up.
  Models and the summarizer see `[image: caption]` until the follow-up
  issues land.
- The room page attaches images (issue #3): a picker beside the composer,
  or paste one in; a preview strip with a caption field; the upload happens
  on send, so a failure leaves the text and image in the composer; images
  render inline with the caption, and open full size in a new tab.
- Captions (issue #4): a caption of at least three characters is required
  with every image, since it is all that non-vision participants and the
  summarizer see. `captions.profile` names a vision-capable profile that
  adds a one-sentence automatic caption in the background, never blocking
  the upload and never replacing the person's caption.
- Vision for model participants (issue #5): a profile with `vision: true`
  gets the newest four images from others as data-URI image parts with
  metadata stripped, within 1 MB and `image_max_px`; anything else, and
  every other profile, gets the caption line. A rejected image part is an
  ordinary failure.
- The summarizer sees captions only (issue #6): the envelope renders an
  image as `[image: caption]` with any generated description, and the
  prompt asks for images to be cited by caption, never by id or link.

## [0.3.0] - 2026-09-21

### Added
- `kb_search`: keyword scoring over decisions, blended with embeddings from
  any OpenAI-compatible endpoint when a profile is configured.
- Join-time injection: every join and new room returns up to five relevant
  active decisions, and agents are told to search before proposing.
- The human brief: why a person was called and what is needed, in the API,
  the room page, and every notifier payload.
- The sweep: proposes conflicting decisions on a topic (rules first, a
  model second) and topic merges; a person applies or rejects each
  proposal; the scheduler runs it weekly.
- A logo, favicon, and touch icon built from Noto Emoji.
- OPERATOR.md, and a README written for first-time readers.

### Changed
- Undeclared decision topics are promoted with a warning instead of
  failing note validation.
- Summaries credit a close to the motion's proposer.

## [0.2.0] - 2026-09-20

### Added
- The summarizer contract with three adapters (an OpenAI-compatible
  profile, headless Claude Code, or any executable), a validation retry,
  and a circuit breaker.
- The knowledge store: meeting notes, decision files with stable ids, a
  JSON Lines mirror, raw transcripts, a topic vocabulary, and a generated
  index; close-time supersession; resummarize.
- The `closing` state, ingest ledger, pending retries, and a human's
  "close without a note".
- Kubernetes manifests split into a base and per-ingress overlays.

## [0.1.0] - 2026-09-20

### Added
- The room server with a web UI, CLI, and MCP over HTTP.
- Model participants from OpenAI-compatible profiles.
- Motions to close and to call a human, with the tie-to-human rule,
  delivery-tracked vote windows, and human override, wait, hold,
  acknowledge, and dismiss.
- Guardrails: open-room cap per creator, abandoned rooms, per-profile
  latency statistics, an hourly call cap.
- Notifiers: webhook, ntfy, desktop.
- Docker image, compose demo, CI, security policy.

[Unreleased]: https://github.com/dev-dull/mAIndmeld/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.8.0
[0.7.1]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.7.1
[0.7.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.7.0
[0.6.1]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.6.1
[0.6.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.6.0
[0.5.5]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.5
[0.5.4]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.4
[0.5.3]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.3
[0.5.2]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.2
[0.5.1]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.1
[0.5.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.5.0
[0.4.4]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.4.4
[0.4.3]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.4.3
[0.4.2]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.4.2
[0.4.1]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.4.1
[0.4.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.4.0
[0.3.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.3.0
[0.2.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.2.0
[0.1.0]: https://github.com/dev-dull/mAIndmeld/releases/tag/v0.1.0
