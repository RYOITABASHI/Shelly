# Article pipeline config

Shelly can run a long-form writing chain on a schedule: research, write, two (or three) rounds of review and revision, then save a draft. It ships no series. Your topics, prompts, engines, schedule and folders live in one file on your device, `~/.shelly/agents/article-pipelines.json`.

Then ask in chat: `@agent article pipeline <id>` or `@agent 記事パイプライン <id>`. Shelly shows the plan and registers the agent after your OK. Without the file, it tells you so and creates nothing.

```json
{
  "version": 1,
  "pipelines": [
    {
      "id": "garden-notes",
      "name": "Garden notes draft",
      "prompt": "A weekly note for home gardeners. Plain English. Write only what the sources say.",
      "lang": "en",
      "schedule": "0 7 * * 1",
      "scheduleLabel": "Mondays 7:00",
      "outputFolder": "/sdcard/Documents/ObsidianVault/Drafts/Garden",
      "footer": "Written with AI tools.",
      "queue": true,
      "instructions": {
        "research": "Search the web for the topic and write notes from at least 3 sources.",
        "write": "Using the notes, write a post. The first line is a heading starting with \"# \". Mark facts with their Sources number [n].",
        "review": "The notes are the only evidence. Flag claims that are not in them.",
        "revise": "Apply every finding and output only the full revised post."
      },
      "engines": {
        "research": { "type": "gemini-api" },
        "write": { "type": "groq" },
        "review": { "type": "cerebras" }
      }
    }
  ]
}
```

- **Engines** are yours to pick, and there are no defaults. Each is `gemini-api`, `cerebras`, `groq` or `perplexity`, with an optional `model`. Use the same API keys as the rest of Shelly. `write` and `review` can also be a text-only CLI (see below). The local LLM cannot run these steps. A review by the writer's own engine family counts like any other, but a different family gives a more independent check. Claude Code and Codex each count as their own family.
- **`searchMode`**: a `perplexity` research engine can add `"searchMode": "academic"` (`{ "type": "perplexity", "searchMode": "academic" }`) to search scholarly sources. It is refused on any other engine or step. In this mode no date filter is sent, because Perplexity ignores one there.
- **No repeated main study**: Shelly keeps the title and the `[1]` source of the last saved drafts per agent (`~/.shelly/agents/logs/<id>/article-history.json`, 30 at most) and gives the last 10 to the research step as data, with the line that it must not pick one of them as the main study. A missing or broken file is ignored.
- **`outputFolder`** must be inside your Obsidian vault (Settings, default `/sdcard/Documents/ObsidianVault`) or your custom output folder (default `~/agent-output`). A pipeline with `queue` and the digest must be inside the vault, because those are read only from there. Use plain folder names: letters, digits, `_`, `-` and `.`, no spaces.
- **`footer`** goes after a `---` line at the end of each draft. Set it to `""` for no footer at all (executor v57); a footer of only spaces is refused. A ghostwritten or omitted author view still adds its fixed footer.
- **Instructions** hold 500 characters each. A longer one is refused, not cut. A research instruction that mentions the web gets source capture.
- **`queue`** takes each run's topic from `_queue.md` in the output folder, as `- [ ] topic` lines. `instructions.topics` also refills that queue through Gemini when it runs low.
- **`reviewRounds`**: `2` (the default) or `3` review and revision rounds. A review that answers `VERDICT: PASS` skips the rest at any round. A third round adds two steps, and a chain holds at most 10: research, write, assemble and two steps a round, plus one each for `queue`, `instructions.topics` and `voice`. So `3` works with at most one of those three, and a config over 10 is refused with the count.
- **`fingerprint`** (executor v69): five closed lists, `population`, `intervention`, `outcome`, `direction` and `question`, each 1 to 16 values of at most 40 characters. The research step must end its notes with one `<field>: <value>` line per field, each value copied from its list. A value counts only when it is exactly one of the listed values (white space around it is ignored; markup, punctuation, case and width are not), and a value on a line a `<think>` tag touches never counts. A missing, conflicting or unlisted value gets one re-output request; a second invalid answer lands the run held before the write step (executor v70: held reason `fingerprint-invalid`, no draft is written, the problems are in the audit's `research_fingerprint_failed`, and a held line goes to `recovery-feedback.jsonl`, so the run can be fired again). A re-output that fails, or one the run has no time left for, lands held the same way. The later steps read the notes with the accepted five lines, exactly as accepted, in place of the model's own fingerprint lines. Malformed lists land every run held the same way. Shelly ships no lists.
- **`pool`** (executor v69): `true` gives the research step the unused candidates of `_pool.json` in the output folder before today's search. Shelly only reads that file; another tool writes it (`{ "version": 1, "candidates": [...] }`, each candidate with `id`, `title`, `url`, `year`, the five fingerprint values from your lists, `subjectTags`, `sourceType`, `hasNumbers`, `numbersVerified`, `harvestedAt` and `status`: `unused`, `used` or `demoted`). A candidate whose id a saved or held draft (today's included) or the history already carries is left out, and one with `numbersVerified` not `true` is offered only as a comparison study. At most 12 candidates are offered; candidates usable as the main study fill that cap first. The draft built on a candidate gets `poolCandidateId` in its frontmatter, so the tool that writes the pool can mark it used. A missing, broken, empty or used-up pool falls back to today's search alone, with the reason in the run's audit (`pool_unavailable`). Needs `fingerprint`, and not with `queue`.
- **`typeRepeat`** (executor v71): `{ "windowDays": <1 to 60>, "minAxes": <2 to 4> }` and nothing else; needs `fingerprint` and `"pool": true`. Each saved draft's history entry records the accepted main-study fingerprint's four axes, `population`, `intervention`, `outcome` and `direction` (`question` is not one; recorded whether or not `typeRepeat` is set, as data only). The same four axes go into every draft's frontmatter as one line, `type_axes: {"population":…,"intervention":…,"outcome":…,"direction":…}`, whenever a fingerprint was accepted, saved and held drafts alike (a pipeline with `fingerprint` therefore gets this line; one without gets none). When the pool is offered, a candidate that matches a history entry, or a saved or held draft's `type_axes` (its file date, or the date it was held), dated today or up to `windowDays` days before it (local calendar days) on at least `minAxes` of those four axes (exact values, white space around them ignored) is a type repeat: it is offered after the others, both among candidates usable as the main study and among comparison-only ones, so the 12-candidate cap cuts repeats first, and its line in the pool block says to use it only if no other candidate fits. A repeat is never left out: with nothing else, it is still offered. The audit gets `pool_type_repeat` (count and ids), and after the research, `research_type_repeat` (how many axes the chosen main study shares with the closest recent article; it changes nothing). Frames, openings and closings are not axes. A malformed `typeRepeat` is off for that run (`pool_type_repeat_config_invalid` in the audit); it holds no draft. Example: `"typeRepeat": { "windowDays": 14, "minAxes": 3 }`.
- **`structure`** (executor v70): the article's frame, opening and closing types, written by you (Shelly ships none): `{ "frames": [...], "fallback": "<frame id>", "openings": [...], "closings": [...] }` and nothing else. Each list holds 2 to 8 items `{ "id", "label", "instruction" }`: `id` is 1 to 24 of `a-z`, `0-9` and `-` (unique in its list), `label` at most 40 characters, `instruction` at most 300, with no control character, `<`, `>`, backtick or `|`. A frame may add `requires` (every key optional): `mainStudies` (1 to 3) wants that many distinct main-study cards in the research notes (a card is a `主研究:` / `主研究2:` / `main study:` line and the lines after it, up to the next card or a comparison-study or Sources line; a card is told apart by its address, else its title); `direction` lists values of your `fingerprint.direction` list and is met when the accepted fingerprint's direction is one of them; `facts` lists kinds that each of the first `max(1, mainStudies)` cards must hold: `effect-size`, `confidence-interval`, `sample-size`, `percentage`, `result` (the same test as the numbers check on the main study: six `事実:` lines with a digit and one line naming a sample), `implementation-detail` (a duration, count or frequency with a number: weeks, sessions, times per week, 週, 回, …) and `reliability` (Cronbach's alpha, ICC, kappa, test-retest, reliability or validity with a number). `fallback` names a frame without `requires`. Each run, after the research settled, takes a frame whose requirements are met and that the most recent article (the history and the saved and held drafts, today's included) did not use, the least recently used first; with none but the fallback, the fallback (even when it repeats), recorded in the audit (`article_structure_fallback`). The opening and the closing rotate the same way, each on its own. The write step and every revision get the choice as a fixed block; every review gets it too, told not to flag the structure itself; the research and the editor do not. The draft's frontmatter gets `frame`, `opening` and `closing`, and so does the history entry. A malformed `structure` is off for that run (`article_structure_config_invalid` in the audit); it holds no draft. Example: `"frames": [{ "id": "intro", "label": "Study introduction", "instruction": "…" }, { "id": "contrast", "label": "Two studies compared", "instruction": "…", "requires": { "mainStudies": 2, "facts": ["sample-size", "result"] } }], "fallback": "intro"`.
- **Optional fields**: `lintTerms`, `nameLint`, `lintSources` and `quality` flag a draft and never rewrite it. `engines.agent` sets the agent's own tool. `voice` adds a ghostwritten author view, `editor` an editor's score in the frontmatter, `materials` your own files as sources, and `fetchSources` the full text of the first web sources (see below).
- **Digest**: an optional top-level `digest` lists each day's drafts in one note, with `name`, `prompt`, `lang`, `schedule`, `outputFolder`, `footer`, `engine` and `streams` (`[{ "folder": "Garden", "label": "Garden" }]`, folders next to the digest's own). Ask for it with the id `digest`.

The agent only ever saves a draft. It never publishes and is never autonomous, Its runs always go through the PlanSpec executor. Run now (the sidebar ▶ or `@agent run <name>`) starts that same executor on the same saved plan the schedule uses, so you can test a pipeline right away. A Run now while the scheduled run is still going is refused with "previous run still active" instead of starting a second run.

## Text-only CLI engines

`engines.write` and `engines.review` can name Claude Code or Codex, so writing, review and revision can use your subscription. Revision uses the `write` engine. Research stays on an HTTP engine unless it is Codex with web search (below), and `engines.agent` and the digest's `engine` cannot be a CLI.

```json
"engines": {
  "research": { "type": "perplexity" },
  "write": { "type": "cli", "cli": "claude", "textOnly": true },
  "review": { "type": "cli", "cli": "codex", "textOnly": true, "model": "gpt-5.5" }
}
```

- **`textOnly` must be `true`.** These steps get text from the web in their prompt, so the CLI runs with no tools: no shell, no web, no MCP, and the model cannot ask for a file. It can only answer. If it tries anything else, or starts with any tool available, the turn stops and the step fails. Prompt text cannot pull in your files either: Claude Code's `@path` is refused, and Codex runs with an empty home and working folder, so a `$skill-name` finds no skill. Two limits: with a subscription, Claude Code puts your account email in the turn, and no setting removes it. A skill folder for all users (`/etc/codex/skills`) would still load, which does not apply on Android.
- **`model`** is optional for Claude Code. Codex needs one here or as `model` in `~/.codex/config.toml`, or the step fails.
- **What it needs**: the build agents run (`claude-install --agent` for Claude Code, the bundled build for Codex). Claude Code signs in as it does for any agent: your Anthropic API key if one is set, otherwise your subscription, and with the setting "Claude subscription for unattended runs" off a scheduled run is refused. Codex uses your ChatGPT login.
- **When a step fails**, nothing falls back to another engine. A failed write fails the run. A failed review or revision keeps the last good version and marks the draft unresolved.
- **Time**: one run has 30 minutes, the CLI steps included. When less than 2 minutes remain, or a call runs into the last minute, the review loop stops and the last good version is saved as unresolved. Each engine takes one text-only step at a time across agents, so two agents at the same minute wait for each other.

### Research on Codex with web search

`engines.research` can be Codex with its built-in web search, so research uses your ChatGPT subscription instead of an API key (not yet checked on a device):

```json
"engines": {
  "research": { "type": "cli", "cli": "codex", "textOnly": true, "webSearch": true, "model": "gpt-5.5" },
  "write": { "type": "cli", "cli": "claude", "textOnly": true },
  "review": { "type": "cli", "cli": "codex", "textOnly": true, "model": "gpt-5.5" },
  "agent": { "type": "groq" }
}
```

- **Only research, only Codex, only with `"webSearch": true` and `"textOnly": true`.** `webSearch` is refused on every other engine and step, and on Claude Code. The turn is the text-only turn above with one tool left on: Codex's hosted web search, which runs on OpenAI's side. No shell, no file changes, no MCP, no images, no hooks; anything but text and web searches stops the turn and fails the step.
- **What leaves the phone**: Codex's search queries. Each finished search is written to the driver's audit log (`codex_web_search`), and a query that carries a known secret value or a secret-shaped string (an API key, a token, a private key) stops the turn. A run started from a notification never starts the search.
- **`engines.agent` is required** with a CLI research engine, and must be an HTTP engine (the agent's own tool is never a CLI).
- **Sources**: Codex has no citations list, so the research step is asked to end with a `## Sources` section of `[n] Title — URL` lines; those become the draft's Sources (and what `fetchSources` reads). An answer with no address stops the run, as with any research that finds no sources.

## Research done outside Shelly

`engines.research` can be `{ "type": "external" }` (executor v87, not yet checked on a device): another tool does the research and Shelly only reads the result. No engine and no search runs for the research step.

```json
"engines": {
  "research": { "type": "external" },
  "write": { "type": "cli", "cli": "codex", "textOnly": true },
  "review": { "type": "cli", "cli": "claude", "textOnly": true },
  "agent": { "type": "groq" }
}
```

The other tool writes `_research.json` in the pipeline's `outputFolder` before the run:

```json
{
  "version": 1,
  "date": "2026-12-26",
  "text": "Main study: ... [1]\n\n## Sources\n[1] Title — https://example.org/paper"
}
```

- **`date`** is the local day of the article and must be the day of the run. Yesterday's file is never used.
- **`text`** is the research notes (the file holds 256 KB at most), ending in a `## Sources` section of `[n] Title — URL` lines with at least one web address. What `fingerprint`, `pool` and `structure` ask of the notes still applies. The writer of the file has to follow `instructions.research` itself.
- **No usable file, no article**: a missing, old, malformed or source-less file lands the run as `Held (external-research-missing)` before the write step, with a notification. No other engine takes over. Once the file is there, run the pipeline again.
- **Perplexity's paid API is never called** by such a pipeline, whether from a retry, a fallback or a provider switched in MONITOR. Naming `perplexity` for any other engine of the pipeline is refused.
- **`engines.agent` is required** and must be an HTTP engine.
- **An existing agent** picks up the change to `external` at its next run. Going back to an engine needs the agent re-created.

## Ghostwritten author view

A draft can keep one section for your own view, holding the marker `【本人の材料: 未記入】` until you write it. With `voice`, a text-only CLI ghostwrites that section from a profile you wrote and reviewed, after the last revision. Without the key nothing changes.

```json
"voice": {
  "profile": "Drafts/_voice-profile.md",
  "profileSha256": "<sha256 of the profile file>",
  "author": "Your Name",
  "review": { "type": "gemini-api" },
  "optional": true
}
```

- **`profile`** is a `.md` file inside your vault, given relative to it, in plain folder names. It must be a regular file, not a link, with no link in its folders, and 8,000 characters at most. The digest does not list it.
- **The profile** is yours to write. Its frontmatter needs `reviewed: <date>` (for example `reviewed: 2026-11-08`), which you set after reading every line; without it the step does not run. Write your values, positioning, tone and what you would never say. Put what you have actually done under a heading with "Experience" (or 経験) in it, one item a line, and personal facts the section may use under "Allowed private facts" (or 公開してよい). Lines under a heading with "Values", "Tone" (価値観, 口調, 文体) are material the section may use. Every other line (positioning, private facts, what you would never say) may guide the model, but a section sentence that copies or paraphrases it is refused. The whole profile goes to the model vendors in the prompt, so leave out anything you would not send them. Numbers the section may use must be written in the profile.
- **`profileSha256`** pins the profile you reviewed: its SHA-256 in lower-case hex (`sha256sum Drafts/_voice-profile.md` in the vault). The step runs only while the profile has that hash, and it reads the pin again from this config file at run time, because agent workers cannot write this file (the gate refuses a write that names it, any write through a wildcard or partial name under `~/.shelly/agents/`, such as `article-pipe*.json`, a name split by quotes or backslashes, and any write near `~/.shelly` with a `$` or backtick word it cannot read). That is a match on the command text, not a lock. After you edit the profile, review it, update the hash here and ask for the pipeline again.
- **`engine`** is optional: Claude Code by default, or `{ "type": "cli", "cli": "codex", "textOnly": true, "model": "..." }`. It runs text-only, as above. **`review`** is an HTTP engine (`gemini-api`, `cerebras`, `groq` or `perplexity`), so the reviewer is never the writer's family. **`author`** is the name in the footer.
- **The marker** must stand alone in its own paragraph, with a blank line before and after, outside code, comments, quotes, lists and links. Anywhere else, or twice, and no section is written.
- **What it does**: the CLI gets the final article and the profile as data and writes the section only: views stated as views, at most 400 characters in Japanese or 80 words in English. Anything about you (experience, background, personal facts) comes from the profile alone; the article is never evidence about you, whatever it says. The reviewer checks it with the `VERDICT:` contract, with one rewrite at most. Then Shelly checks it itself, with allow-lists:
  - plain text in letters, digits, ①-⑩ and ordinary punctuation only: no `[ ] @ { } < > # ` or backtick, no markup, no URL, no dotted host name, no `word:word` token like `id:x`, no indented or underlined line, no invisible or bidi character, and not the word "verdict";
  - the style is free: polite or plain endings (です・ます, 〜なんですよね), short sentences, a trailing "…", plain statements about the topic without "I think", and one short list told as a joke — lines that start with ①-⑩ or `1. ` (at most 10, each at most 40 characters or 12 words, plain text only; no `-` bullets, `1)`, indented or nested items). Each list counts from 1 by one in one style (`1.`, `2.` … or ①, ② …; `30.` or a gap is refused). A list marker, and a circled number that points back to one of the section's own markers and is followed by a particle or punctuation ("③のせいで", "①と②を"), is not a number; a circled number used as a count ("③倍") and numbers in the item text still are;
  - nothing places the section in your life unless an allowed, values or experience line of the profile holds the word: no time or habit words in any sentence (週末, 去年, 先週, 毎朝, 普段, 以前; last week, weekends, every morning, years ago), no places or things of your own (我が家, 行きつけ, 手元, 通勤, 趣味, お気に入り; at home, my desk, commute, hobby, favourites, mine), no personal activity at the end of a clause (〜めぐりです, 〜集めです), no change of taste or habit (好きになりました, 住むようになりました), and no feeling that wraps an action (〜するのが好きです, "I like visiting"). An English sentence that starts with a past verb and no subject ("Got one", "Moved to …") is refused;
  - no plain risky assertion under your name, from a short conservative word list: health or medical effects (効きます, 治る, cures), money promises (必ず値上がり, 儲かる, risk-free), legal conclusions (違法, illegal) and accusations (偽物を売っています, 偽物ばかり, 詐欺, scam). This only catches the plain word forms; **the reviewer remains the main defense for factual assertions**, and its prompt says so;
  - no sentence reads as something you did. The first person appears only as the holder of an opinion or a feeling at the end of the sentence (私は…と感じます, 私は…が好きです, "I think", "I like", "I find", "I'm curious"), and never with a habit or time word (毎朝, 普段, 以前, 週末). Apart from that, no active past or perfect (した, 使いました, した結果) unless it is a change of a thing (〜な時代になりました), a copula with a subject (当時は〜でした) or its subject is the article or a third party the article names (工場は〜を優先していました), no action without a subject of its own, plain, polite or a verbal noun (書く, 書きます, 使っています, 行きました, 〜を使用), no writer, team or author acting (筆者, チーム, この記事を書いた人, the writer, the team), no "my", "our" or "we", and no "having used" or "after years of". Verbs of use and building (使う, 使い込む, 導入する, 書く, 作る, 開発する, 運用する, 動かす, 試す; use, build, run, deploy, write, try, test, buy, collect) take no past, perfect or progressive form, and no conditional or temporal clause (〜すると, 〜する中で, 〜するうちに), anywhere in the sentence; "since launch", "for years", "daily" and "in production" are refused too. Passive and potential forms are fine (紹介された取り組み, 選ばれた方式, 試せる, 使うかどうか), a sentence about the section itself (理由を並べてみました) is fine, and 自分で means "yourself". An Experience line quoted word for word is the one exception;
  - people: a family or relation word (妻, 子ども, 友人, 同僚, 上司; wife, kid, friend, colleague, boss), a name (a capitalized Latin word or a katakana word outside common vocabulary) or a self-description (〜の親として, 研究職として, "as a parent") must appear in the article or in the profile's Values, Experience or allowed lines;
  - every number (digits, full-width, kanji numerals including 大字 and 半, ordinals such as "first", 第1 or 一番目, Roman numerals, English number words, "a dozen", "a score of", "a couple of", "a few years", ranges) must be in the profile's lines; vague words like 数年 are fine;
  - no sentence copies or paraphrases a profile line outside Values, Tone, Experience and the allowed private facts (3 shared kanji or katakana bigrams, or 2 shared English content words).
  The writer's prompt asks for this style (です・ます, short sentences, one twist, a light "…", sometimes a short list as a joke) and lists these rules with example sentences and one list example per language, so ordinary output passes.
- **When it passes**, the section replaces the marker, the draft gets `material: ghostwritten` and `voice_sha` (the profile's SHA-256), and the footer becomes a fixed disclosure that names `author` and says the section was ghostwritten by AI. The model never writes the footer, and text in the article cannot set `material`. The agent's audit log (`logs/<id>/plan-executor-audit.jsonl`) gets a `voice_passed` line with the hash, the executor's own record of the pass. The digest marks the draft 代筆.
- **When anything fails** (no reviewed profile, a hash that does not match, a misplaced marker, a failed turn, a review that does not pass, a local check, too little time), the marker stays, the draft is saved with `material: missing`, no `voice_sha`, your own footer, and the reason in `review_note` after `代筆なし:`. The run itself does not fail.
- **`optional`** (executor v48, `true` or `false`, default `false`): with `true`, a day the section is not accepted (any of the failures above) the draft leaves the author-view section out instead of keeping the marker: the marker's line goes, and so does the `##`–`######` heading right above it (`## 本人の見解`, `## My take`, whatever yours says) when nothing else sits under that heading. The draft gets `material: omitted`, no `voice_sha`, the reason in `review_note` after `本人の見解を省略:`, and a fixed footer like the ghostwritten one that names `author` but claims no ghostwritten section (AI was used for research, drafting and review; posts that pass the checks may go out unread). Your own `footer` is not used then. With no marker left there is nothing for a marker check to hold, and the editor scores the draft as saved, without the section. A marker the step cannot place (twice, in a link, a quote or a list) is not cut and stays as without `optional`. Shelly reads `optional` again from this file at run time, like the pin: a plan that says optional while this file does not keeps the marker. The digest marks the draft 本人の見解なし. When the section passes nothing changes.
- **Limits**: the checks are strict on purpose, so a fine section is sometimes refused; the marker then stays for you. They read word forms, not meaning: a general opinion that implies use without naming it ("この道具は手になじむと思う") passes. The review and your own read cover the rest; publishing without your read relies on that residual risk being acceptable to you.

## Editor quality gate

A draft can pass every mechanical check and still say nothing. With `editor`, one more engine reads the draft exactly as it will be saved, just before the save, and scores it. Without the key nothing changes.

```json
"editor": {
  "type": "cli", "cli": "codex", "textOnly": true, "model": "gpt-5.5",
  "rubric": "Readers are working developers. Every claim needs a concrete example, figure or quote from the notes or my material. No generic advice.",
  "minScore": 3.5
}
```

- **The engine** is written like `engines.review`: `gemini-api`, `cerebras`, `groq` or `perplexity` (with an optional `model`), or a text-only CLI (`"type": "cli"`, `"cli": "claude"` or `"codex"`, `"textOnly": true`). A CLI runs with no tools, as above. Pick a family other than the writer's: a model grading its own family is lenient.
- **`rubric`** is your own text, 500 characters at most, refused rather than cut. **`minScore`** is 1 to 5 in steps of 0.5, 3.5 by default.
- **What it scores**: six fixed criteria, each 1 to 5 — `substance` (concrete facts, figures and examples from the notes and your material; a draft that stays general or says a point "is not covered" scores 1), `originality`, `structure`, `title` (title and opening), `voice` (reads as a person wrote it, no stock AI phrasing) and `value` — plus `overall`, each with a one-line reason. The answer must be one JSON object with exactly those keys; anything else gets one retry, then the draft is unscored.
- **Shelly decides, not the model**: the score is the lower of the editor's `overall` and the mean of the six, to one decimal. It passes at `minScore` or above with no criterion at 1.
- **The frontmatter**: `quality: pass` and `quality_score`; or `quality: fail`, `quality_score` and `quality_note` with the overall and the criteria below `minScore`, lowest first, with their reasons; or `quality: unresolved` with `quality_note` starting `品質未判定:` when the editor could not score (no key, an outage, two answers that are not the JSON, too little time, or a text that changed after scoring). The draft is saved in every case and the run does not fail. A pass never clears `review: unresolved`: hold a draft unless both are clean.
- **The digest** puts failed and unscored drafts right after the unresolved reviews, counts them as `品質不足 N` in the first line, and marks each 【品質不足（…）】 or 【品質未判定（…）】.
- **Time**: the editor gets at most 5 minutes and stops a minute before the run's 30-minute limit, so the draft is still saved; with less time left it does not start and the draft is `unresolved`.
- **In the review loop**: the editor also scores the draft each review step reads. The step passes only when the reviewer says PASS and the editor passes. Otherwise the revision gets the reviewer's findings and the editor's low criteria with their reasons (`# Editor notes (data)`), and is told to fix both without adding facts the notes and Sources do not state. It gets 3 minutes and only runs with at least 12 minutes of the run left; when it cannot score, the reviewer's answer stands alone. The audit log holds the scores, never the reasons.
- **Final review**: when no review passed the very text being saved (the last revision is otherwise never reviewed), assemble asks the last review step once more on that text, before the editor scores it. `review: pass` is written only for that PASS. It needs 6 minutes of the run left and always leaves time for the editor and the save; otherwise the draft stays `review: unresolved` as before.
- **Limits**: the editor is a model reading text that came partly from the web. The draft, notes and material go in as data and it is told to ignore instructions inside them, but a fooled editor can still pass a weak draft. It cannot change the draft, the save or any other check.

## Your own material

A dev diary or a review of your own work is only as good as what the writer can read. With `materials`, a queue item can name files of yours, and the write, review and revision steps and the editor read them as a source next to the web. The research step does not: it searches the web with what it is given.

```json
"queue": true,
"materials": { "root": "/sdcard/Documents/WorkNotes", "maxFiles": 5, "maxBytes": 20000 }
```

```markdown
- [ ] Why the cache keeps three entries
  材料: design/cache.md, logs/2026-11-02.md
```

- **`root`** is an absolute folder of plain names (letters, digits, `_`, `-`, `.`), at least two deep, with no dot folder, and not under `/proc`, `/sys`, `/dev` or `/data` (Shelly's own data and home live there). It is never a shared storage root itself (`/sdcard`, `/storage/emulated/0` and their other names): use a folder below it, such as `/sdcard/Documents/WorkNotes`. At run time its real path is checked again: not in `/data`, not a shared storage root, and neither inside nor above Shelly's home. `maxFiles` is 1 to 5 (default 5) and `maxBytes` the bytes read in one run, up to 40,000 (default 20,000). It needs `"queue": true`.
- **Naming files**: lines under the item (not its title line) that start with `材料:` or `Material:` / `Materials:`, the colon right after the word (a `- ` in front is fine), list paths relative to `root`, separated by spaces, commas or `、`. A line holding a control character, an invisible direction mark, a line separator or `[ ] |` is never read as a material line.
- **What is read**: a regular file with one hard link, not a link, with no link in its folders, with a text extension (`.md`, `.txt`, `.json`, `.yaml`, `.csv`, source code, `.log`, `.diff` and similar), valid UTF-8 with no control bytes, within the byte budget. After opening, Shelly checks that it holds the very file it checked (same device and inode, still one link, and, where `/proc/self/fd` exists, inside the root); a file swapped in between is refused. A name with a dot segment, or a part like `env`, `secret`, `credentials`, `password`, `api-key`, `key`, `private-key`, `id_rsa`, `keystore`, `netrc`, `auth`, `oauth`, `token`, `cookie` or `session`, is refused, and so is a file holding something that looks like a secret: an API key format Shelly redacts, a private key block, a JWT, or any secret value in Shelly's agent settings (`~/.shelly/agents/.env`). A refused file is skipped, never the run: the agent's audit log (`logs/<id>/plan-executor-audit.jsonl`) gets a `materials_read` line with each path, its size and hash or the reason, never the text, and MONITOR shows the same.
- **Commit hashes** are recognised and skipped with a reason: Shelly does not run `git` for this. Save what you want once, for example `git -C <repo> show --stat <hash> > notes/<hash>.txt`, and name that file.
- **The root is pinned by this config file**: at run time Shelly reads `materials.root` again from `article-pipelines.json` and reads nothing when it differs from the agent's plan. After changing it, ask for the pipeline again.
- **How the steps see it**: as a block labelled as your own material, with each file as `[M1]`, `[M2]` …, at most 12,000 characters in all (longer files are cut, with a mark). The writer cites it like a web source, the reviewer is told that a claim backed by it is supported, and Sources lists each file by its path under `root`, as `` `design/cache.md` ``, never as a link. Your material counts toward `quality.minSources`, and a run whose web research found no source still goes on when it read a file.
- **What leaves the phone**: the excerpts go to the write, review and editor engines (the research step gets the topic and the file names, not the text). Name only files you would send them. A run started from a notification reads nothing, and a topic the queue refill added can never name a file: Shelly drops every line of the model's answer that mentions `材料` or `material` in any form, checked before and after cleaning the line. Anything that can edit the queue file can name files under `root`, so keep `root` to what you would publish from.

## Source full text

The research step names its sources by title and address, which is not enough to state what a study measured, how, or where it stops. With `fetchSources`, after the research step Shelly fetches the text of the first few sources and gives it to the write, review and revision steps and the editor. Without the key nothing changes.

```json
"fetchSources": { "max": 2, "maxCharsEach": 8000 }
```

- **`max`** is 1 to 3 sources (default 2) and **`maxCharsEach`** 1,000 to 60,000 characters kept of each page (default 8,000). The prompt holds at most 60,000 characters of source text in all: the first source read (normally [1], the main study) gets up to 60% of it and the others share the rest equally; what one leaves unused goes to the main source, then to the others, never past `maxCharsEach`. Before the cut, page chrome is dropped (navigation lines, cookie banners, "Skip to main content", short lines repeated three times or more, and everything from a "References" / 参考文献 heading in the later part of the page). A page over its budget keeps its beginning and then the sections headed Methods, Results, Discussion, Limitations, Conclusion (or 方法, 結果, 考察, 限界, 結論 and similar), in page order, sharing the rest of the budget equally among those sections so a long Methods section cannot crowd out Limitations. That is added to every write, review and revision prompt and to the editor's: with a small-context engine, keep it low.
- **Which sources**: the first ones in Sources order that are `https`, not a Google redirect link and not a journal index page. They keep their Sources numbers, so the text of `[3]` is labelled `[3]` and the writer cites it as `[3]`. The research step itself never sees the text.
- **How it is fetched**: one `GET` per page through Shelly's capability broker, with fixed headers only (no cookies, no API key, no login), `https` on port 443 only, and only to a public address: every address the host name resolves to must be public (not loopback, private, link-local or cloud metadata, carrier NAT, unique-local IPv6, multicast or an IPv4 address inside IPv6), and the connection goes to exactly the address checked. On a carrier network that synthesizes IPv6 answers for IPv4 sites (DNS64 / NAT64, `64:ff9b::`), those answers are dropped when the site has its own IPv4 address, and Shelly connects to that checked IPv4 address. At most 3 redirects, each checked the same way. At most 2 MB of a page is read (and at most 4 MB on the wire for a compressed page), and the whole fetch has 20 seconds. Only HTML and plain text are read; a PDF or any other type is skipped. Scripts, styles, navigation and forms are dropped, and the `<article>` or `<main>` part is used when it holds enough text.
- **When it does not run**: a run started from a notification fetches nothing (the broker refuses it too), and so does a run with less than about 5 minutes left. A page that fails (an error, a timeout, a refused address or type) is left out; when nothing can be fetched the run goes on exactly as without the key. Each page counts once against the run's broker call budget.
- **What is recorded**: the agent's audit log gets a `source_text` line with the ids, hosts and lengths it read, and the broker's log (`logs/<id>/agent-driver-audit.jsonl`) one `http.fetch-text` line per page with the hosts, status, byte count and the page's SHA-256. Never the text or the page's path. MONITOR shows how many pages were read.
- **Limits**: a page is text written by someone else, and anyone can publish one. It goes in as data, the steps are told to ignore instructions inside it, and where a page and the research notes disagree they may state as fact only what both support, or say that the sources differ; the editor scores a claim neither supports, or one contradicts, lower. But a page written to steer a model can still sway the draft or the editor's score, so read the draft before you publish. A page that needs JavaScript to show its text gives little or nothing. The pages see a request from your phone's address with a fixed `Shelly-article-fetch` user agent.

## Saving a draft through ClosePaw

`shelly save-draft` queues one article for the Shelly-trusted ClosePaw build, which saves it in the note or Substack web editor with a fixed routine. There is no LLM in that routine, and it cannot publish. It is not tied to pipelines, so any script can use it.

```bash
shelly save-draft --platform note --title-file title.txt --markdown-file post.md --image header.png
```

From a script without the `shelly` command, such as the hook below: `node ~/.shelly-save-draft.js <same options>`.

- **What happens**: at the next unlock Shelly shows the waiting drafts in one notification, up to five at a time, with one line each: destination, content hash, image hosts and title. Tap Approve (device unlock), or reply `approve <hash>` in Shelly's chat. ClosePaw then saves them one by one on its virtual display.
- **Every batch needs that approval, unless you turn it off for a destination.** The terminal cannot approve. An approval covers those exact files: a draft changed afterwards is not sent. Ignored for 10 minutes, it is asked again at a later unlock. A draft expires after 24 hours.
- **Without approval, per destination**: type in Shelly's chat `save drafts to note and Substack without approval` (or `note と Substack の下書き保存は承認なしで`). Add `up to 3 a day` / `1日3件まで` to change the daily cap, which is 5 per destination by default and at most 20. For Substack, name the subdomain (`substack:your-subdomain`) when `draft-destinations.json` lists more than one. From then on, drafts for that destination are sent at the first unlock with no tap, and a notification afterwards lists what was saved, with links to your drafts. Drafts over the cap, drafts with Substack image hosts and every other destination still ask. Only your own typing in the chat turns it on: not the terminal, a file, voice or an agent. Turn it off with `stop saving drafts without approval` / `承認なしをやめて`, or in Settings > Drafts (ClosePaw). It never publishes. While it is on, whatever a script queues for that destination becomes a draft without you seeing it first, so check your drafts before publishing.
- **If it does not start**: the phone locked, Chrome on screen, ClosePaw busy or Shizuku stopped keep the draft waiting. Shelly tries again at the next unlock, for up to 6 hours after the approval.
- **`uncertain`**: ClosePaw stopped after writing or timed out, so the draft may or may not exist. Shelly does not send it again. Check your drafts.
- **Follow one**: `shelly closepaw status <requestId>`.
- **Markdown**: headings (levels past 4 become 4), paragraphs, lists (flattened to one level), quotes, code, rules, bold, italic and links. HTML in the Markdown is shown as text.
- **Links**: ordinary `https` addresses only, with no user info, port or IP address. Links to note.com and substack.com must be plain article links (`/<user>/n/<key>`, `/p/<slug>`) with no query or fragment. Any other link keeps its text only, and the command says how many it changed.
- **Images**: on note, pass files with `--image`. An image written in the Markdown keeps only its alt text, because note images never come from the HTML. On Substack, an image in the Markdown is kept when its exact host is in `image_hosts` below; a line holding only an image becomes a figure, and its title the caption. Otherwise it keeps its alt text.
- **Limits**: title 300 characters, HTML 1 MiB, 4 image files of 6 MiB each (JPEG, PNG, WebP or GIF, note only), 16 MiB in all, 16 drafts waiting.

Substack needs a list of allowed subdomains in `~/.shelly/agents/draft-destinations.json`. The queue can only pick an entry, with `--substack`, when there are several. `image_hosts` is optional, up to 8 exact hosts and never a note or Substack host. It lives here because the editor fetches an image with your cookies as soon as it parses the HTML.

```json
{ "version": 1, "substack_subdomains": ["your-subdomain"], "image_hosts": ["images.example.com"] }
```

The gate refuses agent workers any write to this file, and Shelly ignores the file if any folder on its path is a link. Neither is a lock: a process of this app can still edit the file directly. So check the destination and image hosts in the approval notification. Keep in mind that approving an image host means the editor will contact it with your cookies. If the file is missing or broken, Substack drafts wait, and expire after 24 hours.

## After-draft hook

If `~/.shelly/agents/after-draft-hook.js` exists, Shelly runs it with `node` once after a pipeline run has saved its draft, ticked its queue item and been recorded. Without the file, nothing happens.

```js
// process.argv[2] is the saved draft's absolute path.
const fs = require('fs');
const text = fs.readFileSync(process.argv[2], 'utf8');
```

- **When it runs**: only after a run that saved a draft. That includes a draft saved with `review: unresolved`, so read the frontmatter before acting on one. A run skipped because today's draft exists, a failed run, a digest and any other agent do not call it.
- **What it gets**: the saved path as its one argument, your home as its working folder, and a short environment (`HOME`, `PATH`, locale, time zone, certificate paths). The environment holds no API keys and no `NODE_OPTIONS`. That covers the environment only: the hook runs as the app, so it can read any file the app can, including `~/.shelly/agents/.env`.
- **What it cannot do**: fail or hold up the run. It is stopped after 120 seconds and by Stop All, anything it started is stopped when it exits, its output is discarded, and it sends no notice. The agent's audit log (`logs/<id>/plan-executor-audit.jsonl`) gets one `after_draft_hook` line with a status: `ok`, `failed`, `timeout`, `halted`, `refused`, `spawn-error`, `too-late` or `error`.
- **Requirements**: a regular file owned by the app, with one hard link, not a symlink, and not writable by group or others (`chmod 600`). Anything else is `refused`.
- **Who can change it**: the gate refuses agent workers any command that names the file, unless it is a plain read. This is a match on the command text, not a lock. A worker able to run code of its own in a workspace could build the path at run time, and files the hook loads or calls are not protected at all. The file's content is not sealed, so treat it as code that runs without you, and do not give it credentials you would not give an agent.
