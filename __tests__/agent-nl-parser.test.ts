import { parseAgentNL, parseStartNotBefore } from '@/lib/agent-nl-parser';
import type { SocialConnectorMeta } from '@/store/types';

// The scheduler accepts ONLY these three cron shapes (lib/agent-scheduler.ts).
// Any non-null schedule the parser emits MUST match one of them, or the agent
// would silently never fire — the spec's hard requirement (§2.1).
// Single-day OR a multi-day DOW list (e.g. "1,5" = Mon/Fri) — both accepted by
// lib/agent-scheduler.ts (DOW_LIST_RE) and the native AgentAlarmReceiver.
const WHITELIST_CRON = /^(\*\/\d+ \* \* \* \*|0 \*\/\d+ \* \* \*|\d+ \d+ \* \* \*|\d+ \d+ \* \* [0-6](,[0-6])*)$/;

describe('parseAgentNL — schedule (JP)', () => {
  it('毎日8時 → daily 0 8 * * *, confident', () => {
    const d = parseAgentNL('毎日8時にXの下書きを作って');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.scheduleConfident).toBe(true);
    expect(d.action.type).toBe('draft');
  });

  it('毎日20時30分 → 30 20 * * *', () => {
    const d = parseAgentNL('毎日20時30分に通知して');
    expect(d.schedule).toBe('30 20 * * *');
    expect(d.action.type).toBe('notify');
  });

  it('毎朝7時 → 0 7 * * *', () => {
    expect(parseAgentNL('毎朝7時にニュースをまとめて').schedule).toBe('0 7 * * *');
  });

  it('毎日夜8時 → 0 20 * * * (PM meridiem)', () => {
    expect(parseAgentNL('毎日夜8時に集計して').schedule).toBe('0 20 * * *');
  });

  it('毎日午後3時半 → 30 15 * * * (午後 + 半)', () => {
    expect(parseAgentNL('毎日午後3時半にレポートを作成して').schedule).toBe('30 15 * * *');
  });
});

describe('parseAgentNL — run immediately (Once)', () => {
  // 'once' here is a sentinel consumed only by decodeCron/buildCron inside
  // AgentConfirmCard (buildCron('once', ...) => null at actual registration
  // time) — never a real cron, so it's deliberately excluded from
  // WHITELIST_CRON / the "invariants" describe block below. Bug: a bare
  // "すぐに"/"今すぐ" answer to the schedule slot-fill question previously fell
  // through every branch to confident:false, looping the follow-up question
  // forever instead of landing on the Once frequency.
  it.each([
    'すぐに', '今すぐ', '今', '直ちに', '即時', '即座に',
    'right now', 'immediately', 'now', 'asap', 'right away',
  ])('%s → schedule "once", confident', (phrase) => {
    const d = parseAgentNL(phrase);
    expect(d.schedule).toBe('once');
    expect(d.scheduleConfident).toBe(true);
  });

  it('does not misfire on a sentence that merely contains "now"/"すぐ"', () => {
    const d = parseAgentNL('毎日8時にすぐ終わるタスクを実行して');
    expect(d.schedule).not.toBe('once');
  });

  // 2026-07-24 on-device finding: "今すぐデバイスのストレージとメモリの
  // 空き容量を教えて" still asked "いつ実行しますか？" — the utterance IS a
  // once-now command, but "今すぐ" appears as a LEADING CLAUSE of a longer
  // sentence, not the whole trimmed string the block above covers (that one
  // is for slot-fill replies, which are always short standalone answers).
  it.each([
    ['今すぐデバイスのストレージとメモリの空き容量を教えて', 'デバイスのストレージとメモリの空き容量を教えて'],
    ['すぐにニュースをチェックして', 'ニュースをチェックして'],
    ['直ちにバックアップを取って', 'バックアップを取って'],
    ['right now check the news', 'check the news'],
    ['immediately back up my files', 'back up my files'],
  ])('%s → schedule "once", confident, and the leading clause is stripped from the prompt', (phrase, expectedPrompt) => {
    const d = parseAgentNL(phrase);
    expect(d.schedule).toBe('once');
    expect(d.scheduleConfident).toBe(true);
    expect(d.prompt).toBe(expectedPrompt);
  });

  it('a bare leading "今" (single char, no すぐ) is NOT treated as once-now — too ambiguous a prefix (今日/今回/今週/…)', () => {
    const d = parseAgentNL('今日のニュースをチェックして');
    expect(d.schedule).not.toBe('once');
  });

  it('a mid-sentence "すぐ" still does not misfire even right after a leading topic', () => {
    const d = parseAgentNL('GitHub Trendingをすぐにまとめて');
    // Not anchored at the very start (topic precedes it) — branch 0b requires
    // the once-now phrase to LEAD the utterance, so this should NOT resolve
    // to 'once' via that path (a topic-first phrasing is out of scope here).
    expect(d.schedule).not.toBe('once');
  });

  // 2026-08-13 on-device QA finding: an utterance combining a notification
  // trigger / conditional lead-in with a "run it right now" clause was
  // matched by neither branch 0 (whole-string) nor 0b (must LEAD the entire
  // utterance) — it fell through to the ambiguous/no-schedule fallback and,
  // reported by QA, could resolve as an unrelated "daily 08:00" cron instead
  // of the user's actual one-shot intent. Three phrasings were reproduced:
  // EN trailing "right now", JP conditional "たら" with no written comma
  // (common in voice dictation), and the same JP conditional WITH a comma.
  it.each([
    'when I get a notification, summarize it right now',
    '通知が来たらすぐに要約して',
    '通知が来たら、今すぐ要約して',
  ])('%s → schedule "once", confident (not an unrelated daily/weekly default)', (phrase) => {
    const d = parseAgentNL(phrase);
    expect(d.schedule).toBe('once');
    expect(d.scheduleConfident).toBe(true);
  });

  it('EN postposed "right now" at the very end of a longer instruction resolves to once', () => {
    const d = parseAgentNL('please back up my important files right now');
    expect(d.schedule).toBe('once');
    expect(d.scheduleConfident).toBe(true);
  });

  it('a trailing bare "すぐ" (no すぐに/今すぐ) is NOT treated as once-now — collides with the locative sense ("駅からすぐ" = nearby)', () => {
    const d = parseAgentNL('最寄り駅からすぐ');
    expect(d.schedule).not.toBe('once');
  });
});

describe('parseAgentNL — interval', () => {
  it('15分ごと → */15 * * * *', () => {
    expect(parseAgentNL('15分ごとにポートをチェックして').schedule).toBe('*/15 * * * *');
  });

  it('every 5 minutes → */5 * * * *, notify', () => {
    const d = parseAgentNL('every 5 minutes notify me of new mail');
    expect(d.schedule).toBe('*/5 * * * *');
    expect(d.action.type).toBe('notify');
  });

  it('90分ごと (out of */N range) → null, not confident', () => {
    const d = parseAgentNL('90分ごとに実行して');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
  });

  it('2時間ごと → 0 */2 * * *, confident', () => {
    const d = parseAgentNL('2時間ごとにバックアップして');
    expect(d.schedule).toBe('0 */2 * * *');
    expect(d.scheduleConfident).toBe(true);
  });

  it('23時間ごと (upper boundary) → 0 */23 * * *, confident', () => {
    const d = parseAgentNL('23時間ごとにバックアップして');
    expect(d.schedule).toBe('0 */23 * * *');
    expect(d.scheduleConfident).toBe(true);
  });

  it('every 3 hours → 0 */3 * * *, confident', () => {
    const d = parseAgentNL('every 3 hours check the server');
    expect(d.schedule).toBe('0 */3 * * *');
    expect(d.scheduleConfident).toBe(true);
  });

  it('25時間ごと (out of */N range) → null, not confident', () => {
    const d = parseAgentNL('25時間ごとにバックアップして');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
  });
});

describe('parseAgentNL — weekly', () => {
  it('毎週月曜9時 → 0 9 * * 1', () => {
    expect(parseAgentNL('毎週月曜9時に週報を作って').schedule).toBe('0 9 * * 1');
  });

  it('毎週日曜10時 → 0 10 * * 0 (Sunday = 0)', () => {
    expect(parseAgentNL('毎週日曜10時にまとめて').schedule).toBe('0 10 * * 0');
  });

  it('every monday at 9am → 0 9 * * 1', () => {
    expect(parseAgentNL('every monday at 9am send a summary').schedule).toBe('0 9 * * 1');
  });

  it('weekly with no time → null, not confident (needs manual time)', () => {
    const d = parseAgentNL('毎週金曜にまとめて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
    expect(d.scheduleLabel).toContain('金');
  });

  it('月曜と金曜の朝8時 → 0 8 * * 1,5 (multi-day, no 毎週 needed)', () => {
    const d = parseAgentNL('月曜と金曜の朝8時に宇宙×AIの論文を集めて');
    expect(d.schedule).toBe('0 8 * * 1,5');
    expect(d.scheduleConfident).toBe(true);
    expect(d.scheduleLabel).toContain('月・金');
  });

  it('毎週月・水・金 → sorted dow list, deduped', () => {
    expect(parseAgentNL('毎週月曜・水曜・金曜の10時に集計して').schedule).toBe('0 10 * * 1,3,5');
  });

  it('EN multi-day: mon and thu at 7am → 0 7 * * 1,4', () => {
    expect(parseAgentNL('every monday and thursday at 7am send a digest').schedule).toBe('0 7 * * 1,4');
  });

  it('multi-day with no time → null, not confident, label keeps all days', () => {
    const d = parseAgentNL('月曜と金曜にまとめて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
    expect(d.scheduleLabel).toContain('月・金');
  });

  it('explicit 毎日 outranks an incidental weekday → daily, not weekly', () => {
    // Regression guard: a 曜-weekday must not hijack an explicit daily marker.
    expect(parseAgentNL('毎日月曜の予定を8時に通知して').schedule).toBe('0 8 * * *');
  });

  it('multi-day schedule clause is stripped from the agent prompt', () => {
    const d = parseAgentNL('月曜と金曜の朝8時に宇宙×AIの論文を集めて');
    expect(d.schedule).toBe('0 8 * * 1,5');
    expect(d.prompt).not.toContain('月曜');
    expect(d.prompt).not.toContain('8時');
    expect(d.prompt).toContain('論文');
  });

  it('bare separator run 火・金 (no 曜) → 0 8 * * 2,5', () => {
    const d = parseAgentNL('火・金の朝8時にニュースを集めて');
    expect(d.schedule).toBe('0 8 * * 2,5');
    expect(d.scheduleConfident).toBe(true);
    expect(d.prompt).not.toContain('火');
    expect(d.prompt).toContain('ニュース');
  });

  it('bare run 月、水、金 → 0 9 * * 1,3,5', () => {
    expect(parseAgentNL('月、水、金の9時に集計して').schedule).toBe('0 9 * * 1,3,5');
  });

  it('a LONE bare weekday char is NOT treated as a schedule (金=gold ambiguity)', () => {
    // "金" alone (no 曜, no separator run) must stay ambiguous, not become Friday.
    const d = parseAgentNL('金の価格を8時に教えて');
    expect(d.schedule).not.toBe('0 8 * * 5');
    expect(d.prompt).toContain('金の価格');
  });

  it('element pair 火・水 (fire/water) followed by a NOUN is NOT a schedule', () => {
    // Regression (review): a bare run is only a schedule when it leads directly
    // into the time. 火・水の実験を9時に… is 五行 vocab, not Tue/Wed.
    const d = parseAgentNL('火・水の実験を9時に記録して');
    expect(d.schedule).not.toBe('0 9 * * 2,3');
    expect(d.prompt).toContain('実験');
  });

  it('celestial pair 日・月 (sun/moon) followed by a NOUN is NOT a schedule', () => {
    const d = parseAgentNL('日・月の周期を8時に観測する');
    expect(d.schedule).not.toBe('0 8 * * 0,1');
    expect(d.prompt).toContain('周期');
  });

  it('but 火・水 leading DIRECTLY into the time IS a schedule (Tue/Wed)', () => {
    // Same chars, schedule shape: adjacency to the time is the disambiguator.
    expect(parseAgentNL('火・水の朝8時に在庫を確認して').schedule).toBe('0 8 * * 2,3');
  });

  it('colon time after a bare run schedules AND strips the clause from the prompt', () => {
    const d = parseAgentNL('火・金の8:00にニュースを集めて');
    expect(d.schedule).toBe('0 8 * * 2,5');
    expect(d.prompt).not.toContain('火・金');
    expect(d.prompt).not.toContain('8:00');
    expect(d.prompt).toContain('ニュース');
  });
});

describe('parseAgentNL — daily (EN)', () => {
  it('every day at 8 → 0 8 * * *', () => {
    expect(parseAgentNL('every day at 8 draft a post').schedule).toBe('0 8 * * *');
  });
});

// Phase B (2026-07-22) — Propose-and-Echo default resolution for a bare
// time-of-day WORD (no digit) inside an already-established recurrence.
describe('parseAgentNL — scheduleAssumed (bare time-of-day word defaults)', () => {
  it('毎朝ニュースまとめて (no digit) → daily 08:00, scheduleConfident + scheduleAssumed both true', () => {
    const d = parseAgentNL('毎朝ニュースまとめて');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.scheduleConfident).toBe(true);
    expect(d.scheduleAssumed).toBe(true);
    expect(d.suggestedTime).toEqual({ hour: 8, minute: 0 });
  });

  it('毎日深夜にログを集計して → 深夜 defaults to 00:00 (tested before the broader 夜 entry)', () => {
    const d = parseAgentNL('毎日深夜にログを集計して');
    expect(d.schedule).toBe('0 0 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('毎日夕方にニュースをまとめて → 夕方 defaults to 18:00', () => {
    const d = parseAgentNL('毎日夕方にニュースをまとめて');
    expect(d.schedule).toBe('0 18 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('毎日正午に集計して → 正午/昼 default to 12:00', () => {
    const d = parseAgentNL('毎日正午に集計して');
    expect(d.schedule).toBe('0 12 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('毎日夜にニュースをまとめて → 夜 defaults to 21:00', () => {
    const d = parseAgentNL('毎日夜にニュースをまとめて');
    expect(d.schedule).toBe('0 21 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('weekly variant: 月曜の夜にニュースをまとめて → weekly Mon 21:00, scheduleAssumed true', () => {
    const d = parseAgentNL('月曜の夜にニュースをまとめて');
    expect(d.schedule).toBe('0 21 * * 1');
    expect(d.scheduleConfident).toBe(true);
    expect(d.scheduleAssumed).toBe(true);
  });

  it('explicit digit interpretation ("朝7時") is UNAFFECTED — never marked as assumed', () => {
    const d = parseAgentNL('毎朝7時にニュースをまとめて');
    expect(d.schedule).toBe('0 7 * * *');
    expect(d.scheduleAssumed).toBeUndefined();
  });

  it('explicit digit interpretation ("夜9時") is UNAFFECTED — never marked as assumed', () => {
    const d = parseAgentNL('毎日夜9時に集計して');
    expect(d.schedule).toBe('0 21 * * *');
    expect(d.scheduleAssumed).toBeUndefined();
  });

  it('a daily marker with NO time-of-day word and no digit stays the existing ambiguous "needs restatement" case', () => {
    const d = parseAgentNL('毎日ニュースをまとめて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
    expect(d.suggestedFrequency).toBe('daily');
    expect(d.scheduleAssumed).toBeUndefined();
  });

  it('a genuinely one-shot utterance (no recurrence marker at all) is unaffected', () => {
    const d = parseAgentNL('朝ニュースをまとめて'); // no 毎, no recurrence established
    expect(d.scheduleAssumed).toBeUndefined();
  });

  it('EN "every morning" (no digit) → daily 08:00, scheduleAssumed true', () => {
    const d = parseAgentNL('every morning summarize the news');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.scheduleConfident).toBe(true);
    expect(d.scheduleAssumed).toBe(true);
    expect(d.suggestedTime).toEqual({ hour: 8, minute: 0 });
  });

  it('EN "every evening" (no digit) → daily 21:00, scheduleAssumed true', () => {
    const d = parseAgentNL('every evening summarize the news');
    expect(d.schedule).toBe('0 21 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('EN "every night" (no digit) → daily 21:00, scheduleAssumed true', () => {
    const d = parseAgentNL('every night summarize the news');
    expect(d.schedule).toBe('0 21 * * *');
    expect(d.scheduleAssumed).toBe(true);
  });

  it('EN explicit digit time ("every evening at 6pm") is UNAFFECTED — never marked as assumed', () => {
    const d = parseAgentNL('every evening at 6pm summarize the news');
    expect(d.schedule).toBe('0 18 * * *');
    expect(d.scheduleAssumed).toBeUndefined();
  });

  it('EN explicit digit time ("every morning at 7am") is UNAFFECTED — never marked as assumed', () => {
    const d = parseAgentNL('every morning at 7am summarize the news');
    expect(d.schedule).toBe('0 7 * * *');
    expect(d.scheduleAssumed).toBeUndefined();
  });
});

describe('parseAgentNL — "daily-multi" (multiple specific times per day)', () => {
  it('毎日朝8:00と夜21:00に (colon form) → shared-minute multi-hour cron, confident', () => {
    const d = parseAgentNL('毎日朝8:00と夜21:00にニュースをまとめて');
    expect(d.schedule).toBe('0 8,21 * * *');
    expect(d.scheduleConfident).toBe(true);
  });

  it('every day at 8am and 9pm (EN) → shared-minute multi-hour cron, confident', () => {
    const d = parseAgentNL('every day at 8am and 9pm send a summary');
    expect(d.schedule).toBe('0 8,21 * * *');
    expect(d.scheduleConfident).toBe(true);
  });

  it('毎日8時 (plain single time) is unaffected by the new multi-time path', () => {
    expect(parseAgentNL('毎日8時にニュースをまとめて').schedule).toBe('0 8 * * *');
  });

  it('differing minutes between the two times is out of scope → not confident, no silent drop', () => {
    const d = parseAgentNL('毎日8時15分と21時45分にニュースをまとめて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
  });

  // Bug-fix regressions (found via pre-push adversarial review, just fixed in
  // derivePrompt): the pre-existing single-時 schedule strip only consumed the
  // FIRST "毎日朝8時" occurrence, leaving a dangling "と夜21時に" / "と夜21:00に"
  // leftover fragment in the prompt sent to the agent. A companion leftover-strip
  // regex now removes it. These pin the fix.
  it('kanji-時 form, two times joined by と: prompt drops BOTH time clauses entirely', () => {
    const d = parseAgentNL('毎日朝8時と夜21時にAをやって');
    expect(d.prompt).toBe('Aをやって');
  });

  it('mixed 時-form + colon-form: prompt drops BOTH time clauses (colon-shaped leftover)', () => {
    const d = parseAgentNL('毎日朝8時と夜21:00にAをやって');
    expect(d.prompt).toBe('Aをやって');
  });

  it('the schedule side of the kanji-時 two-time case was already correct before the prompt fix', () => {
    expect(parseAgentNL('毎日朝8時と夜21時にAをやって').schedule).toBe('0 8,21 * * *');
  });
});

describe('parseAgentNL — cross-model (Codex) review fixes', () => {
  // G-1: "1日1回" family = once per day → daily marker.
  it('1日1回 / 1日に1回 / 一日一回 are recognised as a daily recurrence', () => {
    for (const u of [
      'arxivを1日1回チェックして8時に通知',
      '1日に1回ニュースを8時にまとめて',
      '一日一回8時に集計して',
    ]) {
      expect(parseAgentNL(u).schedule).toBe('0 8 * * *');
    }
  });

  it('1日1回 WITHOUT a time → daily suggestion, not a one-shot', () => {
    const d = parseAgentNL('arxivを1日1回チェックして要点を3行で教えて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
    expect(d.suggestedFrequency).toBe('daily');
  });

  // G-1 date-collision guard: "7月1日" / "21日" are DATES, not "once per day".
  it('a date context (7月1日に1回 / 21日に1回) is NOT treated as daily', () => {
    expect(parseAgentNL('7月1日に1回9時に通知して').schedule).not.toBe('0 9 * * *');
    expect(parseAgentNL('21日に1回9時にまとめて').schedule).not.toBe('0 9 * * *');
  });

  // G-1 compound-日 guard (pre-push review): a kanji day-word + "1回" is a ONE-SHOT
  // ("today/tomorrow, once"), NOT a daily recurrence. The required leading "1日"
  // run keeps these out.
  it('compound 日 one-shots (今日に1回 / 明日に1回 / 誕生日に1回) are NOT daily', () => {
    for (const u of ['今日に1回9時にまとめて', '明日に1回9時に通知して', '誕生日に1回9時に祝って']) {
      expect(parseAgentNL(u).schedule).not.toBe('0 9 * * *');
      expect(parseAgentNL(u).scheduleConfident).toBe(false);
    }
  });

  // G-2: a stated recurrence without a time carries a frequency suggestion so the
  // card pre-selects it instead of falling to 'once'/run-now.
  it('毎日 without a time → suggestedFrequency daily (schedule still null)', () => {
    const d = parseAgentNL('毎日ニュースまとめて');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
    expect(d.suggestedFrequency).toBe('daily');
  });

  it('毎週金曜 without a time → weekly suggestion with the dow', () => {
    const d = parseAgentNL('毎週金曜にまとめて');
    expect(d.suggestedFrequency).toBe('weekly');
    expect(d.suggestedDowList).toBe('5');
  });

  it('月曜と金曜 without a time → weekly suggestion with the multi-dow', () => {
    expect(parseAgentNL('月曜と金曜にまとめて').suggestedDowList).toBe('1,5');
  });

  // EN time: the number bound to "at" wins over an earlier bare number.
  it('EN: "top 10 posts at 8" → 8:00, not 10:00', () => {
    expect(parseAgentNL('every day process top 10 posts at 8').schedule).toBe('0 8 * * *');
  });

  // EN H:MM with meridiem — minute AND am/pm must both survive (pre-push review).
  it('EN: H:MMpm / H:MMam keep both minute and meridiem', () => {
    expect(parseAgentNL('every day at 8:30pm summarize').schedule).toBe('30 20 * * *');
    expect(parseAgentNL('daily 11:45pm digest').schedule).toBe('45 23 * * *');
    expect(parseAgentNL('every day 9:15am report').schedule).toBe('15 9 * * *');
    expect(parseAgentNL('every day 12:30am notify').schedule).toBe('30 0 * * *');
    expect(parseAgentNL('every day 8pm post').schedule).toBe('0 20 * * *');
  });

  it('EN: a bare number with no time marker is NOT a time', () => {
    const d = parseAgentNL('summarize 5 articles every day');
    expect(d.suggestedFrequency).toBe('daily'); // daily intent kept
    expect(d.suggestedTime).toBeUndefined(); // "5" not mistaken for 5:00
  });

  // derivePrompt: a topic BEFORE a mid-sentence schedule clause survives.
  it('strips the schedule clause in place, preserving the leading topic', () => {
    const d = parseAgentNL('GitHub Trendingを毎日8時にまとめて');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.prompt).toContain('GitHub Trending');
    expect(d.prompt).not.toContain('毎日');
    expect(d.prompt).not.toContain('8時');
  });

  // JP time: 昼N時 is afternoon, but 昼12時 stays noon (guarded by hour < 12).
  it('昼3時 → 15:00, 昼12時 → 12:00', () => {
    expect(parseAgentNL('毎日昼3時に通知して').schedule).toBe('0 15 * * *');
    expect(parseAgentNL('毎日昼12時に通知して').schedule).toBe('0 12 * * *');
  });

  // 2nd-pass Codex review (correct branch): cadences not expressible in the
  // whitelisted weekly cron must NOT be registered as a plain weekly.
  it('隔週/第N週/第N曜/週N回 are forced to manual, not silently registered weekly', () => {
    for (const u of ['隔週月曜9時にまとめて', '第2月曜の9時に集計して', '第3週の月曜9時に通知', '週3回9時にまとめて']) {
      const d = parseAgentNL(u);
      expect(d.scheduleConfident).toBe(false);
      expect(d.schedule).toBeNull();
    }
  });

  // The trailing 日 of 曜日 must not be mis-read as Sunday in the bare-run path.
  it('月曜日と火曜日 / 水・木曜日 → no spurious Sunday (0)', () => {
    expect(parseAgentNL('月曜日と火曜日の9時にまとめて').schedule).toBe('0 9 * * 1,2');
    expect(parseAgentNL('水・木曜日の9時に集計して').schedule).toBe('0 9 * * 3,4');
  });

  // Ordering invariant: the non-expressible-cadence guard must run BEFORE the
  // daily/weekly paths, so a 毎日+第N collision stays manual (not confident daily).
  it('the 隔週/第N guard outranks an explicit daily marker (ordering regression)', () => {
    expect(parseAgentNL('毎日第2週の月曜9時に通知して').scheduleConfident).toBe(false);
    expect(parseAgentNL('毎日第2週の月曜9時に通知して').schedule).toBeNull();
  });

  // Genuine weekday 日 (Sunday) must survive — only the 曜日 trailer is stripped.
  it('日曜日と土曜日 keeps Sunday → 0,6', () => {
    expect(parseAgentNL('日曜日と土曜日の9時にまとめて').schedule).toBe('0 9 * * 0,6');
  });
});

describe('parseAgentNL — ambiguous / unparseable (never silently register)', () => {
  // 2026-10-08 (one-shot schedules): a bare time with no frequency word is
  // now a ONE-TIME run at that time (today, or tomorrow when already past) —
  // flagged oneShotImplicit so it always gets one human confirm and the
  // summary declares the once-vs-daily interpretation.
  it('bare time, no frequency → implicit one-shot + suggestedTime pre-fill', () => {
    const d = parseAgentNL('8時にメールをチェックして');
    expect(d.schedule).toBe('@at 8:00');
    expect(d.scheduleConfident).toBe(true);
    expect(d.oneShotImplicit).toBe(true);
    expect(d.suggestedTime).toEqual({ hour: 8, minute: 0 });
    expect(d.prompt).toBe('メールをチェックして');
  });

  it('no time, no frequency → null, not confident', () => {
    const d = parseAgentNL('ニュースを要約して');
    expect(d.schedule).toBeNull();
    expect(d.scheduleConfident).toBe(false);
  });
});

describe('parseAgentNL — action layer (capability boundary)', () => {
  it('URL present → webhook with extracted url', () => {
    const d = parseAgentNL('毎日8時に https://example.com/hook にPOSTして');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.action.type).toBe('webhook');
    expect(d.action.webhookUrl).toBe('https://example.com/hook');
  });

  it('explicit "コマンド実行" → cli (no command inferred)', () => {
    const d = parseAgentNL('毎日9時にコマンド実行して結果を保存');
    expect(d.action.type).toBe('cli');
    expect(d.action.command).toBeUndefined();
  });

  it('explicit 「シェルコマンドで…」 → cli even when 「コマンド」 and 「実行」 are separated by the object clause (bug #162 sixth-shape follow-up)', () => {
    // Verbatim on-device repro utterance (versionCode 1995): previously fell
    // to the draft default, where the local model fabricated an execution
    // transcript instead of running anything.
    const d = parseAgentNL('今すぐ、シェルコマンドで/sdcard/probe_verify2.txtにtestと書き込んで実行して');
    expect(d.action.type).toBe('cli');
    expect(d.action.command).toBeUndefined();
  });

  it('a mere mention of シェルコマンド (の-genitive, not を/で) does NOT escalate to cli', () => {
    const d = parseAgentNL('毎日9時にシェルコマンドの使い方を1つ教えて');
    // 「教えて」 resolves to notify — the load-bearing assertion is only that
    // a genitive mention of シェルコマンド never triggers the cli privilege
    // escalation.
    expect(d.action.type).not.toBe('cli');
  });

  it('default delivery is draft (never publish)', () => {
    const d = parseAgentNL('毎日8時にブログ記事を書いて');
    expect(d.action.type).toBe('draft');
    // 'publish' is not a representable action type — draft is the safe default.
    expect(['draft', 'notify', 'webhook', 'cli']).toContain(d.action.type);
  });

  it('SNS publish wording still stays draft-only unless a webhook or cli is explicit', () => {
    for (const text of [
      '毎日8時にXへ投稿する下書きを作って',
      '毎朝Substackに公開する記事を準備して',
      'every day at 8 prepare a post for X and publish it later',
    ]) {
      expect(parseAgentNL(text).action.type).toBe('draft');
    }
  });

  it('generic task does NOT escalate to cli', () => {
    expect(parseAgentNL('毎日8時に要約を作って').action.type).toBe('draft');
  });

  it('an explicit "ドラフト" mention wins over "通知" used as a NOTIFY-001 trigger-condition word, not a delivery verb', () => {
    // Live on-device bug (2026-07-13): "LINEで通知が来たら…ドラフトを作成して" was
    // misclassified as action=notify because detectAction's notify check matched
    // the bare "通知" substring, even though it describes the notification-trigger
    // CONDITION here, not the delivery action -- the user explicitly asked for a
    // draft. The explicit "ドラフト" signal must take priority.
    const d = parseAgentNL('LINEで通知が来たら「新着メッセージあり」ってドラフトを作成して');
    expect(d.action.type).toBe('draft');
  });

  it('a bare "通知" with no draft/下書き mention still resolves to notify (regression guard for the fix above)', () => {
    expect(parseAgentNL('LINEで通知が来たら教えて').action.type).toBe('notify');
  });

  it('the mirror case also resolves correctly: 下書き as the trigger condition, 通知 as the delivery action', () => {
    // Found during review of the fix above: naively prioritizing draft-keywords
    // over notify-keywords fixes "通知(条件)+ドラフト(動作)" but breaks the mirror
    // "下書き(条件)+通知(動作)" case the same way. Scoping both keyword scans to
    // the clause after "たら" (the delivery clause) resolves both directions.
    expect(parseAgentNL('下書きができたら通知して').action.type).toBe('notify');
    expect(parseAgentNL('下書きを保存したらLINEで知らせて').action.type).toBe('notify');
  });
});

describe('parseAgentNL — X-posting (API-only, app.act UI-automation fallback removed entirely)', () => {
  // X-posting used to fall back to 'draft' + a caveat (Phase 0) because there was
  // no `app-act` action type to target. Phase 2 added the schema and made
  // X-posting resolve to app-act UNCONDITIONALLY. 2026-08-01 (project owner
  // decision — app-act cannot run while the phone is locked, defeating the
  // point of a scheduled/autonomous agent, now that a real X API connector
  // exists): with NO X connector registered, "Xに投稿して" now resolves to
  // draft + a "register a connector" caveat instead of silently handing back
  // a UI-automation action that will just sit there the next time the phone
  // is asleep. See the next describe block for the connector-registered path,
  // which resolves to a real `social-post` (API) action instead. app-act
  // itself was later removed from the product entirely, so this is now the
  // ONLY fallback shape X-posting phrasing can ever resolve to.
  // LINE-posting still hits the OLD unconditional-fallback shape (no API
  // connector exists for it at all) — see the next-but-one describe block —
  // so these two phrasings must NOT be confused.
  it('"Xに投稿して" with no connector registered resolves to draft + a register-a-connector caveat', () => {
    const d = parseAgentNL('毎日8時にXに投稿して');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('"post to X" (EN phrasing) with no connector also resolves to draft + caveat', () => {
    const d = parseAgentNL('every day at 8 post to X');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('"tweet this" (no platform NAME mentioned) still resolves to draft + the register-a-connector caveat', () => {
    // "tweet this" carries a posting verb but never the literal word "X"/
    // "twitter" — detectSocialPost finds no platform at all, so needsSetup
    // never fires and detectAction falls through to the plain draft default;
    // detectActionCaveat's own X_POST_RE match (which this exact phrase is
    // one of) then attaches the same no-connector caveat as the named-platform
    // case above, now that app-act (the action type this used to target) has
    // been removed from the product entirely.
    const d = parseAgentNL('毎朝ニュースをまとめてtweet this');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('a たら-conditional, with no connector, still scopes detection to the delivery clause (draft + caveat, not a false match on the condition)', () => {
    // "記事が完成したらXに投稿して" — condition = "記事が完成", action = "Xに投稿して".
    const d = parseAgentNL('記事が完成したらXに投稿して');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('stays draft with NO caveat when X-posting phrasing is absent entirely', () => {
    const d = parseAgentNL('毎日8時にブログ記事を書いて');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toBeUndefined();
  });
});

describe('parseAgentNL — X-posting resolves to the real API connector (social-post) when one is registered (2026-08-01)', () => {
  function xConnector(overrides: Partial<SocialConnectorMeta> = {}): SocialConnectorMeta {
    return {
      id: 'my-x',
      platform: 'x',
      label: 'My X',
      host: 'api.x.com',
      fields: ['refreshToken', 'clientId'],
      createdAt: 0,
      ...overrides,
    };
  }

  it('"Xに投稿して" with exactly one X connector resolves DIRECTLY to social-post', () => {
    const d = parseAgentNL('毎日8時にXに投稿して', [xConnector()]);
    expect(d.action).toEqual({
      type: 'social-post',
      socialPost: { platform: 'x', connectorId: 'my-x', text: '{{result}}' },
    });
    expect(d.actionCaveat).toBeUndefined();
  });

  it('"post to X" (EN phrasing) with a connector also resolves to social-post', () => {
    const d = parseAgentNL('every day at 8 post to X', [xConnector()]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') expect(d.action.socialPost?.platform).toBe('x');
  });

  it('recognizes "twitter"/"エックス"/"ツイッター" aliases too, not just the bare letter', () => {
    expect(parseAgentNL('毎日8時にツイッターに投稿して', [xConnector()]).action.type).toBe('social-post');
    expect(parseAgentNL('毎日8時にエックスに投稿して', [xConnector()]).action.type).toBe('social-post');
    expect(parseAgentNL('every day at 8 post to twitter', [xConnector()]).action.type).toBe('social-post');
  });

  it('a bare letter "x" inside an unrelated word does NOT falsely match (word-boundary guard)', () => {
    // "Excelに投稿して" contains the substring "x" but is not an X-posting
    // request — the single-character alias must be \b-guarded or this would
    // false-positive on any word ending in "x" immediately before に/で.
    const d = parseAgentNL('毎日8時にExcelに投稿して', [xConnector()]);
    expect(d.action.type).not.toBe('social-post');
  });

  it('2+ registered X connectors is ambiguous — surfaces as candidates for slot-fill to ask, without silently picking one', () => {
    // 2+ candidates does NOT force draft via needsSetup (that only fires on
    // zero usable connectors — see parseAgentNL's resolution order); action
    // stays whatever detectAction resolved (the plain draft default, now that
    // app-act has been removed from the product entirely) as a placeholder
    // while socialPostCandidates carries the ambiguity for the UI to resolve.
    const d = parseAgentNL('毎日8時にXに投稿して', [xConnector(), xConnector({ id: 'my-x-2', label: 'My X 2' })]);
    expect(d.action.type).toBe('draft');
    expect(d.socialPostCandidates).toHaveLength(2);
  });

  it('resolves an Articles intent through one registered X connector', () => {
    const d = parseAgentNL('毎日8時に記事として投稿して', [xConnector()]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') {
      expect(d.action.socialPost).toMatchObject({
        platform: 'x',
        connectorId: 'my-x',
        isArticle: true,
        title: 'X Article',
        text: '{{result}}',
      });
    }
    expect(d.actionCaveat).toBeUndefined();
  });

  it('keeps the existing Articles draft caveat when no X connector is registered', () => {
    const d = parseAgentNL('毎日8時に記事として投稿して');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('X Articles');
  });

  it('does not auto-resolve Articles when two X connectors are registered', () => {
    const d = parseAgentNL('post to Articles', [xConnector(), xConnector({ id: 'my-x-2', label: 'My X 2' })]);
    expect(d.action.type).not.toBe('social-post');
    expect(d.socialPostCandidates?.map((connector) => connector.id)).toEqual(['my-x', 'my-x-2']);
  });

  it('does not treat a bare Japanese article noun as an X Articles signal', () => {
    const d = parseAgentNL('今日読んだ記事の感想を書いて', [xConnector()]);
    expect(d.action.type).not.toBe('social-post');
    expect(d.actionCaveat).toBeUndefined();
    expect(d.socialPostCandidates).toBeUndefined();
  });

  it('no caveat when the action resolves to something other than draft', () => {
    const d = parseAgentNL('毎日9時にコマンド実行して結果を保存');
    expect(d.action.type).toBe('cli');
    expect(d.actionCaveat).toBeUndefined();
  });
});

describe('parseAgentNL — LINE-posting caveat (still not supported, unlike X)', () => {
  // LINE-posting deliberately keeps the OLD Phase-0-style fallback: `draft` +
  // a user-facing caveat. X graduated to a real `social-post` (API) action
  // when a connector is registered (see the describe block above); LINE has
  // no API dispatch mechanism at all, so its NL detection stays draft+caveat.
  it('"LINEに投稿して" stays draft and sets a user-facing caveat', () => {
    const d = parseAgentNL('毎日8時にLINEに投稿して');
    expect(d.action.type).toBe('draft');
    expect(typeof d.actionCaveat).toBe('string');
    expect(d.actionCaveat!.length).toBeGreaterThan(0);
  });

  it('"send this to LINE" (EN phrasing) also stays draft with a caveat', () => {
    const d = parseAgentNL('every day at 8 send this to LINE');
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toBeTruthy();
  });

  it('a bare "LINEで知らせて" (notify, not post) is unaffected — resolves to notify, no caveat', () => {
    // Regression guard: LINE_POST_RE must not collide with the pre-existing
    // notify-keyword branch ("知らせ") that already handles this phrasing.
    const d = parseAgentNL('毎日8時にLINEで知らせて');
    expect(d.action.type).toBe('notify');
    expect(d.actionCaveat).toBeUndefined();
  });
});

describe('parseAgentNL — social-post intent detection (2026-07-22)', () => {
  // The UI gap this closes: previously "Blueskyに投稿する" always fell to
  // `draft` (local save only, never actually posts) because the parser had
  // no notion of the `social-post` action type at all. See detectSocialPost
  // in lib/agent-nl-parser.ts and shouldUseChatConfirm/summarizeAgentDraftAsText
  // in lib/agent-plan-summary.ts for the chat-native confirm side.
  function connector(overrides: Partial<SocialConnectorMeta> = {}): SocialConnectorMeta {
    return {
      id: 'my-mastodon',
      platform: 'mastodon',
      label: 'My Mastodon',
      host: 'mastodon.social',
      fields: ['accessToken'],
      createdAt: 0,
      ...overrides,
    };
  }

  it('resolves to a real social-post action when exactly one registered connector matches the named platform', () => {
    const d = parseAgentNL('毎日8時にニュースをまとめてMastodonに投稿して', [connector()]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') {
      expect(d.action.socialPost).toEqual({ platform: 'mastodon', connectorId: 'my-mastodon', text: '{{result}}' });
    }
    expect(d.actionCaveat).toBeUndefined();
    expect(d.socialPostCandidates).toBeUndefined();
  });

  it('EN "post this to Bluesky" phrasing also resolves', () => {
    const conn = connector({ id: 'me-bsky', platform: 'bluesky', label: 'My Bluesky', host: 'bsky.social', fields: ['handle', 'appPassword'] });
    const d = parseAgentNL('every day at 8, post this to Bluesky', [conn]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') {
      expect(d.action.socialPost?.platform).toBe('bluesky');
      expect(d.action.socialPost?.connectorId).toBe('me-bsky');
    }
  });

  it('a katakana platform name (ディスコード) is recognized', () => {
    const conn = connector({ id: 'my-discord', platform: 'discord', label: 'My Discord', host: 'discord.com', fields: ['webhookUrl'] });
    const d = parseAgentNL('毎朝ニュースをディスコードにシェアして', [conn]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') expect(d.action.socialPost?.connectorId).toBe('my-discord');
  });

  it('resolves via a registered connector\'s own LABEL when no platform name is mentioned', () => {
    const conn = connector({ id: 'company-bot', platform: 'slack', label: '会社Bot', host: 'hooks.slack.com', fields: ['webhookUrl'] });
    const d = parseAgentNL('毎日8時に日報を会社Botに投稿して', [conn]);
    expect(d.action.type).toBe('social-post');
    if (d.action.type === 'social-post') {
      expect(d.action.socialPost?.connectorId).toBe('company-bot');
      expect(d.action.socialPost?.platform).toBe('slack');
    }
  });

  it('a たら-conditional scopes detection to the delivery clause, not the condition (mirrors detectAction\'s own scoping)', () => {
    const d = parseAgentNL('記事が完成したらMastodonに投稿して', [connector()]);
    expect(d.action.type).toBe('social-post');
  });

  it('stays draft with no caveat when no social-post phrasing is present at all', () => {
    const d = parseAgentNL('毎日8時にブログ記事を書いて', [connector()]);
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toBeUndefined();
    expect(d.socialPostCandidates).toBeUndefined();
  });

  it('a bare platform mention with no posting verb does not falsely trigger (discussing Discord, not posting to it)', () => {
    const conn = connector({ id: 'my-discord', platform: 'discord', label: 'My Discord', host: 'discord.com', fields: ['webhookUrl'] });
    const d = parseAgentNL('毎日8時にDiscordのメンバー一覧を作って', [conn]);
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toBeUndefined();
    expect(d.socialPostCandidates).toBeUndefined();
  });

  describe('ambiguity resolution (multiple matching connectors)', () => {
    it('two connectors on the SAME platform: sets socialPostCandidates instead of guessing which one', () => {
      const a = connector({ id: 'personal-masto', label: 'Personal Mastodon' });
      const b = connector({ id: 'work-masto', label: 'Work Mastodon' });
      const d = parseAgentNL('毎日8時にMastodonに投稿して', [a, b]);
      expect(d.action.type).not.toBe('social-post'); // not auto-resolved
      expect(d.socialPostCandidates).toHaveLength(2);
      expect(d.socialPostCandidates?.map((c) => c.id)).toEqual(['personal-masto', 'work-masto']);
    });

    it('two connectors matched purely by their own LABEL (no platform-name phrasing at all) both become candidates', () => {
      const a = connector({ id: 'personal-bot', platform: 'discord', label: 'PersonalBot' });
      const b = connector({ id: 'work-bot', platform: 'slack', label: 'WorkBot' });
      const d = parseAgentNL('毎日8時にPersonalBotかWorkBotに投稿して', [a, b]);
      expect(d.action.type).not.toBe('social-post');
      expect(d.socialPostCandidates?.map((c) => c.id).sort()).toEqual(['personal-bot', 'work-bot']);
    });
  });

  describe('no usable connector — never silently drops the intent', () => {
    it('zero connectors registered at all: falls back to draft with guidance to register one first', () => {
      const d = parseAgentNL('毎日8時にBlueskyに投稿して', []);
      expect(d.action.type).toBe('draft');
      expect(typeof d.actionCaveat).toBe('string');
      expect(d.actionCaveat).toContain('Social Connectors');
      expect(d.socialPostCandidates).toBeUndefined();
    });

    it('omitting the connectors argument entirely behaves the same as an empty list (backward compatible default)', () => {
      const d = parseAgentNL('毎日8時にBlueskyに投稿して');
      expect(d.action.type).toBe('draft');
      expect(d.actionCaveat).toBeTruthy();
    });

    it('a platform is named but the only registered connector is for a DIFFERENT platform: same guidance fallback', () => {
      const conn = connector({ id: 'my-discord', platform: 'discord', label: 'My Discord', host: 'discord.com', fields: ['webhookUrl'] });
      const d = parseAgentNL('毎日8時にBlueskyに投稿して', [conn]);
      expect(d.action.type).toBe('draft');
      expect(d.actionCaveat).toBeTruthy();
      expect(d.socialPostCandidates).toBeUndefined();
    });
  });
});

describe('parseAgentNL — multi-platform simultaneous post detection (2026-07-28)', () => {
  // DEFERRED.md's "エージェント1件から複数プラットフォームへ同時配信できない"
  // entry (backend landed e2b65e16a — Agent.actions?: AgentAction[] — but NL
  // detection stayed unwired). detectSocialPost alone only ever binds ONE
  // platform directly to the posting verb, so a LIST of platforms sharing a
  // single verb used to silently drop every platform except the one
  // immediately before に/で. detectMultiSocialActions closes that gap for
  // exactly the narrow "A and B" list shape — see its doc comment in
  // lib/agent-nl-parser.ts for the full resolution contract.
  function connector(overrides: Partial<SocialConnectorMeta> = {}): SocialConnectorMeta {
    return {
      id: 'my-bluesky',
      platform: 'bluesky',
      label: 'My Bluesky',
      host: 'bsky.social',
      fields: ['handle', 'appPassword'],
      createdAt: 0,
      ...overrides,
    };
  }

  // X posting is API-only (app-act, its old UI-automation fallback, has been
  // removed from the product entirely) — detectMultiSocialActions now
  // requires exactly one registered connector per named platform, X included,
  // same "exactly one connector or abandon" rule as every other platform.
  const xConnector = (overrides: Partial<SocialConnectorMeta> = {}): SocialConnectorMeta => ({
    id: 'my-x',
    platform: 'x',
    label: 'My X',
    host: 'api.x.com',
    fields: ['refreshToken', 'clientId'],
    createdAt: 0,
    ...overrides,
  });

  it('"毎朝ブルースカイとXに投稿して" resolves to a 2-entry actions array (social-post bluesky + social-post x) when both connectors are registered', () => {
    const d = parseAgentNL('毎朝ブルースカイとXに投稿して', [connector(), xConnector()]);
    expect(d.actions).toHaveLength(2);
    expect(d.actions?.[0]).toEqual({
      type: 'social-post',
      socialPost: { platform: 'bluesky', connectorId: 'my-bluesky', text: '{{result}}' },
    });
    expect(d.actions?.[1]).toEqual({
      type: 'social-post',
      socialPost: { platform: 'x', connectorId: 'my-x', text: '{{result}}' },
    });
    // `action` stays in sync as actions[0] so any caller unaware of `actions`
    // keeps working exactly as before this feature existed.
    expect(d.action).toEqual(d.actions?.[0]);
  });

  it('EN "post this to bluesky and x" also resolves to the same 2-entry actions array', () => {
    const d = parseAgentNL('every day at 8, post this to bluesky and x', [connector(), xConnector()]);
    expect(d.actions).toHaveLength(2);
    expect(d.actions?.map((a) => a.type)).toEqual(['social-post', 'social-post']);
  });

  it('"毎朝ブルースカイとXに投稿して" with no X connector registered abandons the multi-target read entirely (X now needs a connector like every other platform)', () => {
    const d = parseAgentNL('毎朝ブルースカイとXに投稿して', [connector()]);
    expect(d.actions).toBeUndefined();
  });

  it('two connector-backed platforms ("DiscordとSlackに投稿して") both resolve when each has exactly one connector', () => {
    const discord = connector({ id: 'my-discord', platform: 'discord', label: 'My Discord', host: 'discord.com', fields: ['webhookUrl'] });
    const slack = connector({ id: 'my-slack', platform: 'slack', label: 'My Slack', host: 'hooks.slack.com', fields: ['webhookUrl'] });
    const d = parseAgentNL('毎日8時にニュースをDiscordとSlackに投稿して', [discord, slack]);
    expect(d.actions).toHaveLength(2);
    expect(d.actions?.map((a) => (a.type === 'social-post' ? a.socialPost?.platform : a.type))).toEqual(['discord', 'slack']);
  });

  it('falls back to the single-target path (no actions array) when the named connector platform is unresolvable', () => {
    // No bluesky connector registered at all — the multi-target read is
    // abandoned rather than registering a partial list; existing
    // single-target detectSocialPost behavior takes over. 2026-08-01
    // (API-over-app-act decision): X alone ALSO now resolves via
    // detectSocialPost, not the old unconditional app-act/X_POST_RE path —
    // with no X connector either, detectSocialPost's needsSetup fires,
    // forcing draft + SOCIAL_POST_NO_CONNECTOR_CAVEAT (a generic
    // "register a connector" message, not bluesky-specific — the more
    // specific "bluesky was dropped" caveat only applies when actionCaveat
    // is still unset, and needsSetup's generic caveat wins the race here).
    // 2026-07-28 on-device finding this test originally covered (bluesky
    // dropped with zero visible trace) still holds: the drop itself is
    // unchanged (the "exactly one connector or abandon" rule stands), the
    // user is never silently left with a partial/wrong result.
    const d = parseAgentNL('毎朝ブルースカイとXに投稿して', []);
    expect(d.actions).toBeUndefined();
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('2+ connectors for a named platform also abandons the multi-target read (ambiguous, cannot pick) — generic no-connector caveat wins since X has none either', () => {
    const d = parseAgentNL('毎朝ブルースカイとXに投稿して', [
      connector(),
      connector({ id: 'my-bluesky-2', label: 'My Bluesky 2' }),
    ]);
    expect(d.actions).toBeUndefined();
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('a fully-resolved multi-target list carries NO caveat (explicit negative)', () => {
    const d = parseAgentNL('毎朝ブルースカイとXに投稿して', [connector(), xConnector()]);
    expect(d.actions).toHaveLength(2);
    expect(d.actionCaveat).toBeUndefined();
  });

  it('a single-platform mention ("Blueskyに投稿して") never populates actions — existing behavior unchanged', () => {
    const d = parseAgentNL('毎日8時にBlueskyに投稿して', [connector()]);
    expect(d.actions).toBeUndefined();
    expect(d.action.type).toBe('social-post');
  });

  it('a bare mention with no shared posting verb ("BlueskyとXの違いを教えて") does not falsely trigger', () => {
    const d = parseAgentNL('毎日8時にBlueskyとXの違いを教えて', [connector()]);
    expect(d.actions).toBeUndefined();
  });
});

describe('parseAgentNL — invariants', () => {
  const samples = [
    '毎日8時にXの下書きを作って',
    '毎日20時30分に通知して',
    '毎朝7時にニュースをまとめて',
    '15分ごとにポートをチェックして',
    'every 5 minutes notify me',
    '毎週月曜9時に週報を作って',
    'every monday at 9am send a summary',
    'every day at 8 draft a post',
  ];

  it('every confident schedule matches a whitelisted cron shape', () => {
    for (const s of samples) {
      const d = parseAgentNL(s);
      if (d.scheduleConfident) {
        expect(d.schedule).not.toBeNull();
        expect(d.schedule!).toMatch(WHITELIST_CRON);
      }
    }
  });

  it('always returns a non-empty name and a routed tool', () => {
    for (const s of [...samples, 'ニュースを要約して', '']) {
      const d = parseAgentNL(s);
      expect(typeof d.name).toBe('string');
      expect(d.name.length).toBeGreaterThan(0);
      expect(d.tool).toBeDefined();
      expect(typeof d.toolLabel).toBe('string');
    }
  });

  it('does not throw on empty / whitespace input', () => {
    expect(() => parseAgentNL('')).not.toThrow();
    expect(() => parseAgentNL('   ')).not.toThrow();
    expect(parseAgentNL('').schedule).toBeNull();
  });
});

describe('parseAgentNL — G6 pipeline preset', () => {
  it('a "パイプライン" request builds the multi-step collection preset (Mon/Fri, autonomous)', () => {
    const d = parseAgentNL('天文学のパイプライン');
    expect(d.orchestrationSteps?.length).toBe(4);
    expect(d.charLimit).toBe(280);
    expect(d.autonomous).toBe(true);
    expect(d.schedule).toBe('0 8 * * 1,5');
    expect(d.scheduleConfident).toBe(true);
    expect(d.schedule!).toMatch(WHITELIST_CRON);
  });

  it.each(['パイプライン', 'パイプラインを作って', 'pipeline'])('%s names no topic, so it is no preset', (text) => {
    const d = parseAgentNL(text);
    expect(d.orchestrationSteps).toBeUndefined();
    expect(d.charLimit).toBeUndefined();
    expect(d.autonomous).not.toBe(true);
  });

  it('keeps a topic as the user wrote it', () => {
    const d = parseAgentNL('STEAM教育のパイプライン');
    expect(d.orchestrationSteps?.[0]).toContain('STEAM教育');
    expect(d.name).toContain('STEAM教育');
  });

  it('carries a custom topic stated before the keyword', () => {
    const d = parseAgentNL('量子コンピュータのパイプライン');
    expect(d.orchestrationSteps?.[0]).toContain('量子コンピュータ');
    expect(d.name).toContain('量子コンピュータ');
  });

  it("the user's own schedule overrides the preset's Mon/Fri, and the topic drops the schedule clause", () => {
    const d = parseAgentNL('毎日8時に量子コンピュータのパイプライン');
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.orchestrationSteps?.length).toBe(4);
    // Topic must be the subject, not "8時に量子コンピュータ".
    expect(d.orchestrationSteps?.[0]).toContain('量子コンピュータ');
    expect(d.orchestrationSteps?.[0]).not.toContain('8時');
  });

  it('an unparseable user schedule falls to manual selection, NOT silently Mon/Fri', () => {
    const d = parseAgentNL('90分ごとに天文学のパイプライン');
    expect(d.orchestrationSteps?.length).toBe(4); // still the pipeline
    expect(d.scheduleConfident).toBe(false); // but the schedule needs picking
    expect(d.schedule).toBeNull();
  });

  it('a normal collection utterance (no パイプライン) stays single-step', () => {
    const d = parseAgentNL('STEAMの最新ニュースを集めて');
    expect(d.orchestrationSteps).toBeUndefined();
  });

  it('does NOT hijack the DevOps / design senses of "pipeline" into the collection preset', () => {
    expect(parseAgentNL('CI/CDパイプラインのエラーを直して').orchestrationSteps).toBeUndefined();
    expect(parseAgentNL('build pipeline failed, fix it').orchestrationSteps).toBeUndefined();
    expect(parseAgentNL('デプロイパイプラインのジョブが失敗した').orchestrationSteps).toBeUndefined();
    expect(parseAgentNL('データパイプラインを設計して').orchestrationSteps).toBeUndefined();
    expect(parseAgentNL('design an ML pipeline architecture').orchestrationSteps).toBeUndefined();
  });
});

describe('parseAgentNL — name derivation does not eat 日/月/金 from non-weekday words', () => {
  // Regression: the weekday stripper '[日月火水木金土]曜?日?' matched a BARE
  // 日月火水木金土, so 今日→今, 日本→本, 金融→融 lost a character in the name.
  it('keeps 今日 in the name (does not strip the 日)', () => {
    expect(parseAgentNL('今日の主要ニュースを出典付きで3つ集めて').name).toContain('今日');
  });
  it('keeps 日本 and 金融 intact', () => {
    expect(parseAgentNL('日本の金融ニュースをまとめて').name).toContain('日本');
    expect(parseAgentNL('日本の金融ニュースをまとめて').name).toContain('金融');
  });
  it('still strips a real weekday token from the name', () => {
    // 月曜日 / 月曜 are schedule words and should NOT survive in the display name.
    expect(parseAgentNL('毎週月曜日に週報を作って').name).not.toContain('月曜');
  });

  // 2026-07-24 on-device finding: "毎週月曜の朝にゴミ出しをリマインドして"
  // derived the name "の ゴミ出し リマインド" — once NAME_STRIP_RE removes
  // "月曜" and "朝" (the tokens straddling it), the connecting "の" was left
  // dangling because it wasn't in the particle-collapse character class.
  it('does not leave a dangling "の" once its neighboring weekday/time-of-day tokens are stripped', () => {
    const name = parseAgentNL('毎週月曜の朝にゴミ出しをリマインドして').name;
    expect(name).not.toMatch(/^の\b/);
    expect(name).not.toContain('の ');
    expect(name).toContain('ゴミ出し');
  });
});

describe('parseAgentNL — autonomous intent (explicit unattended-execution phrasing)', () => {
  // On-device finding 2026-07-15: a hand-authored multi-step tool-pinned
  // draft (Perplexity->local-LLM->Obsidian->X, correctly tool-pinned and
  // scheduled; X-posting resolved to the now-removed app-act action type at
  // the time) was silently registered non-autonomous because there was
  // NO way to set draft.autonomous=true outside the G6 "パイプライン"
  // preset (a fixed-shape exception) -- AgentChatConfirm (used for
  // tool-pinned drafts) has no toggle UI, so the action's Tier-B trust gate
  // could never unlock for a free-form instruction.
  it('is false by default for an ordinary instruction with no autonomy phrasing', () => {
    expect(parseAgentNL('毎日8時にXの下書きを作って').autonomous).toBe(false);
  });

  it('JP: 自律で → autonomous', () => {
    expect(parseAgentNL('毎週月曜と金曜の9時に自律でXに投稿して').autonomous).toBe(true);
  });

  it('JP: 完全無人で → autonomous', () => {
    expect(parseAgentNL('毎日8時に完全無人でニュースをまとめてXに投稿して').autonomous).toBe(true);
  });

  it('JP: 確認なしで → autonomous', () => {
    expect(parseAgentNL('毎日8時に確認なしでXに投稿して').autonomous).toBe(true);
  });

  it('EN: autonomously → autonomous', () => {
    expect(parseAgentNL('every day at 8am, autonomously post a summary to X').autonomous).toBe(true);
  });

  it('EN: without approval → autonomous', () => {
    expect(parseAgentNL('every day at 8am, post to X without approval').autonomous).toBe(true);
  });

  it('does not false-positive on an unrelated use of 確認 ("...を確認して" as a normal instruction verb)', () => {
    expect(parseAgentNL('毎日8時にニュースを確認して通知して').autonomous).toBe(false);
  });

  it('the G6 "パイプライン" preset stays hardcoded autonomous regardless of phrasing (unchanged behavior)', () => {
    expect(parseAgentNL('天文学のパイプラインを作って').autonomous).toBe(true);
  });

  // Negation blind spot (same bug class independently found and fixed in
  // the older detectAutonomousExecutionIntent by f13f56160, 2026-07-11 —
  // that fix never got ported to this newer detector added 2026-07-15,
  // found again during a dead-branch porting-gap audit the same night).
  // A sentence wrapping an AUTONOMOUS_INTENT_RE-matching substring in an
  // outer negation must never resolve to true — the unsafe direction.
  it('EN: "don\'t send it without my approval" is NOT misread as autonomous=true', () => {
    expect(parseAgentNL("every day at 8am post to X, don't send it without my approval").autonomous).toBe(false);
  });

  it('JP: "承認なしでは送信しないでください" is NOT misread as autonomous=true', () => {
    expect(parseAgentNL('毎日8時にコマンド実行して、承認なしでは送信しないでください').autonomous).toBe(false);
  });
});

describe('parseAgentNL — memory (Phase 1)', () => {
  it('JP: 覚えておいて → memory.remember with the fact captured', () => {
    const d = parseAgentNL('私は簡潔な要約が好みだと覚えておいて');
    expect(d.memory?.remember).toBe(true);
    expect(d.memory?.rememberFact).toContain('簡潔な要約');
  });

  it('EN: "remember that …" → memory.remember with the fact captured', () => {
    const d = parseAgentNL('remember that I prefer concise summaries');
    expect(d.memory?.remember).toBe(true);
    expect(d.memory?.rememberFact?.toLowerCase()).toContain('concise summaries');
  });

  it('is absent for ordinary tasks (no false positives)', () => {
    expect(parseAgentNL('毎日8時にニュースを要約して').memory).toBeUndefined();
    expect(parseAgentNL('summarize the news every day').memory).toBeUndefined();
  });

  it('does NOT fire on negated "remember" (statement of not recalling)', () => {
    expect(parseAgentNL("I don't remember the password").memory).toBeUndefined();
    expect(parseAgentNL("I can't remember where I put my keys").memory).toBeUndefined();
    expect(parseAgentNL('覚えていないことを調べて').memory).toBeUndefined();
    expect(parseAgentNL('パスワードを思い出せない').memory).toBeUndefined();
  });

  it('still fires on "don\'t forget" (affirmative keep-this)', () => {
    const d = parseAgentNL("don't forget to water the plants");
    expect(d.memory?.remember).toBe(true);
  });

  it('strips memory markers from the derived display name (G2 P3)', () => {
    // JP: the trigger phrase is not the topic.
    const jp = parseAgentNL('私は簡潔な要約が好みだと覚えておいて');
    expect(jp.name).not.toContain('覚えて');
    expect(jp.name).toContain('簡潔な要約');
    // EN: "remember that" is the trigger, the fact is the name.
    const en = parseAgentNL('remember that I prefer concise summaries');
    expect(en.name.toLowerCase()).not.toContain('remember');
    expect(en.name.toLowerCase()).toContain('concise');
  });
});

describe('parseAgentNL — Phase 6 target scenario: tool-pinned て-form chain ending in an X-post', () => {
  // The literal Japanese utterance from the Phase 6 brief: a weekly schedule +
  // a plain て-form conjunctive chain naming Perplexity then the local LLM, that
  // ends in an X-post. No explicit sequence marker (まず/次に/…) appears anywhere,
  // so this MUST come from detectToolPinnedSteps, not parseStepsFromText.
  const JP_UTTERANCE =
    '毎週月曜9時に、パープレでSTEAM教育×AIの最新論文を集めて、ローカルLLMで日本語要約と自分の見解とリンクを付けて、Xに自動投稿して';

  it('produces a confident weekly Monday 9:00 schedule', () => {
    const d = parseAgentNL(JP_UTTERANCE);
    expect(d.scheduleConfident).toBe(true);
    expect(d.schedule).toBe('0 9 * * 1');
  });

  it('produces >= 2 orchestration steps with the correct per-step tool pins', () => {
    const d = parseAgentNL(JP_UTTERANCE);
    expect(d.orchestrationSteps).toBeDefined();
    expect(d.orchestrationSteps!.length).toBeGreaterThanOrEqual(2);

    const steps = d.orchestrationSteps!;
    const first = steps[0];
    const second = steps[1];
    expect(typeof first).not.toBe('string');
    expect(typeof second).not.toBe('string');
    if (typeof first !== 'string') {
      expect(first.tool).toEqual({ type: 'perplexity', model: 'sonar-deep-research' });
      expect(first.instruction).not.toContain('パープレ'); // instrument phrase stripped (pin kept)
    }
    if (typeof second !== 'string') {
      expect(second.tool).toEqual({ type: 'local' });
      expect(second.instruction).not.toContain('ローカルLLM');
    }
  });

  it('resolves action to draft + a register-a-connector caveat when no X connector is registered', () => {
    const d = parseAgentNL(JP_UTTERANCE);
    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('resolves to a real social-post (API) action when an X connector IS registered', () => {
    const xConnector: SocialConnectorMeta = {
      id: 'my-x', platform: 'x', label: 'My X', host: 'api.x.com', fields: ['refreshToken', 'clientId'], createdAt: 0,
    };
    const d = parseAgentNL(JP_UTTERANCE, [xConnector]);
    expect(d.action).toEqual({
      type: 'social-post',
      socialPost: { platform: 'x', connectorId: 'my-x', text: '{{result}}' },
    });
    expect(d.actionCaveat).toBeUndefined();
  });

  // English paraphrase of the same scenario (kept schedule-free — derivePrompt's
  // EN weekday-clause stripping only handles a LEADING "on Monday at 9" shape,
  // not "Every Monday at 9,"; that pre-existing limitation is orthogonal to what
  // this phase is testing, so the schedule clause is left out of this variant to
  // isolate the orchestration + action assertions).
  const EN_UTTERANCE =
    'Collect the latest STEAM x AI papers with Perplexity, summarize them in Japanese with the local LLM and add my take with links, then post to X automatically.';

  it('EN paraphrase: produces the same tool-pinned steps and (no connector) draft + caveat action', () => {
    const d = parseAgentNL(EN_UTTERANCE);
    expect(d.orchestrationSteps).toBeDefined();
    expect(d.orchestrationSteps!.length).toBeGreaterThanOrEqual(2);
    const [first, second] = d.orchestrationSteps!;
    if (typeof first !== 'string') expect(first.tool).toEqual({ type: 'perplexity', model: 'sonar-deep-research' });
    if (typeof second !== 'string') expect(second.tool).toEqual({ type: 'local' });

    expect(d.action.type).toBe('draft');
    expect(d.actionCaveat).toContain('Social Connectors');
  });

  it('REGRESSION: ordinary て、-containing prose with no tool mention stays single-step', () => {
    // Same clause-boundary shape (て-form + 、) as the target scenario, but no
    // tool name anywhere — must NOT spuriously produce pinned steps. This is
    // the guard for "don't widen the generic splitter" from the Phase 6 brief.
    const d = parseAgentNL('毎朝8時にニュースを集めて、要約して、保存して');
    expect(d.orchestrationSteps).toBeUndefined();
  });

  it('REGRESSION: a plain single-tool mention with no clause chain stays single-step', () => {
    const d = parseAgentNL('パープレで論文を集めて');
    expect(d.orchestrationSteps).toBeUndefined();
  });
});

describe('parseAgentNL — trailing "通知して" step is dropped when action resolves to notify (2026-08-04 on-device repro)', () => {
  // Exact utterance from the on-device repro (Problem D / Bug C): resolves
  // FULLY deterministically (action:'notify' from the trailing 通知して verb,
  // 2 tool-pinned real-work steps from detectToolPinnedSteps) except for the
  // schedule TIME, so it never reaches Tier 3's LLM-led registration at all —
  // it's a Tier 1 (this file) + Tier 2 (single "いつ？" slot-fill question)
  // flow. Before this fix, detectToolPinnedSteps had no notify-only-clause
  // filter (unlike lib/agent-conversational-registration.ts's Tier 3
  // sanitizer, which already dropped it), so "通知して" survived as a bare,
  // tool-less 3rd orchestration step with no real work — the agent-level
  // notify action then delivered whatever that 3rd LLM call happened to
  // hallucinate instead of the real 2nd-step summary.
  const UTTERANCE = '毎日、パープレキシティで最新のAIニュースを集めて、ローカルLLMで要約して、通知して';

  it('resolves action to notify', () => {
    expect(parseAgentNL(UTTERANCE).action.type).toBe('notify');
  });

  it('produces exactly 2 tool-pinned steps, not 3 — "通知して" is dropped', () => {
    const d = parseAgentNL(UTTERANCE);
    expect(d.orchestrationSteps).toBeDefined();
    expect(d.orchestrationSteps!.length).toBe(2);
    const [first, second] = d.orchestrationSteps!;
    if (typeof first !== 'string') {
      expect(first.tool).toEqual({ type: 'perplexity', model: 'sonar-deep-research' });
      expect(first.instruction).not.toContain('パープレ'); // instrument phrase stripped (pin kept)
    }
    if (typeof second !== 'string') {
      expect(second.tool).toEqual({ type: 'local' });
      expect(second.instruction).not.toContain('ローカルLLM');
    }
    for (const step of d.orchestrationSteps!) {
      const instruction = typeof step === 'string' ? step : step.instruction;
      expect(instruction).not.toMatch(/^通知して$/);
    }
  });

  it('REGRESSION: a mid-chain notify-ish clause with real work (「通知内容を作成する」) is kept, not dropped', () => {
    const d = parseAgentNL('毎日、パープレキシティで最新のAIニュースを集めて、通知内容を作成する、ローカルLLMで要約して');
    expect(d.orchestrationSteps).toBeDefined();
    expect(d.orchestrationSteps!.length).toBe(3);
  });

  it('REGRESSION: dropping the trailing notify clause never collapses below 2 steps into a stepless chain', () => {
    // A 2-clause chain ending in a bare notify directive drops to 1 real step,
    // which is below MIN_ORCHESTRATION_STEPS territory — orchestrationSteps
    // must come back undefined (ordinary single-prompt agent), never a
    // 1-element "chain".
    const d = parseAgentNL('毎日、パープレキシティで最新のAIニュースを集めて、通知して');
    expect(d.orchestrationSteps).toBeUndefined();
  });

  it('does NOT drop the trailing step when action is draft (not notify) — scoped exactly like Tier 3', () => {
    const d = parseAgentNL('毎日、パープレキシティで最新のAIニュースを集めて、ローカルLLMで要約して、保存して');
    expect(d.action.type).toBe('draft');
    expect(d.orchestrationSteps).toBeDefined();
    expect(d.orchestrationSteps!.length).toBe(3);
  });
});

// api-call v1.1 deliberately narrows (rather than deletes) v1's UI-only
// boundary: NL may author a non-final apiCall step only when one clause carries
// BOTH a supported provider/host and an explicit API-call marker. Everything
// else retains v1 behavior and stays on the normal model/tool path.
describe('parseAgentNL — api-call v1.1 narrow NL authoring', () => {
  it('upgrades an explicit JP sequence step to a correctly populated Perplexity apiCall', () => {
    const d = parseAgentNL(
      '毎朝8時に、まずパープレのAPIを呼んでSTEAM教育ニュースを検索して、次にローカルLLMで要約して、最後に保存して',
    );
    expect(d.orchestrationSteps).toHaveLength(3);
    const first = d.orchestrationSteps![0];
    expect(typeof first).not.toBe('string');
    if (typeof first !== 'string') {
      expect(first.tool).toBeUndefined();
      expect(first.apiCall).toMatchObject({
        host: 'api.perplexity.ai',
        method: 'POST',
        path: '/chat/completions',
        authRef: 'perplexity',
      });
      const body = JSON.parse(first.apiCall!.bodyTemplate!);
      expect(body.messages[0].content).toContain('STEAM教育ニュース');
      expect(body.messages[0].content).toContain('{{result}}');
    }
  });

  it('upgrades an explicit EN tool-chain clause and replaces its ordinary provider pin', () => {
    const d = parseAgentNL(
      'Call the Perplexity API for STEAM education news, summarize the response with the local LLM, then save the digest.',
    );
    expect(d.orchestrationSteps).toHaveLength(3);
    const first = d.orchestrationSteps![0];
    expect(typeof first).not.toBe('string');
    if (typeof first !== 'string') {
      expect(first.apiCall?.authRef).toBe('perplexity');
      expect(first.tool).toBeUndefined();
    }
  });

  it.each([
    // Provider without explicit API intent: retain model routing.
    '毎週月曜9時に、パープレでSTEAM教育×AIの最新論文を集めて、ローカルLLMで要約して、Xに自動投稿して',
    'Search and summarize via Perplexity, then save the result.',
    // Explicit API marker without a supported provider: no raw request.
    'まずAPIを叩いてニュースを取得して、次に要約して、最後に保存して',
    'First call the API for news. Then summarize it. Finally save it.',
    // Allowlisted host with no curated universal endpoint stays UI-only.
    'まずapi.github.com APIを呼んでreleaseを調べて、次に要約して、最後に保存して',
  ])('does not author apiCall for the near-miss %s', (utterance) => {
    const d = parseAgentNL(utterance);
    for (const step of d.orchestrationSteps ?? []) {
      if (typeof step !== 'string') expect(step.apiCall).toBeUndefined();
    }
  });

  it('never attaches apiCall to the final step, where the executor would ignore it', () => {
    const d = parseAgentNL(
      'まずニュースを集めて、次に要約して、最後にGroq APIを呼んで仕上げて',
    );
    const final = d.orchestrationSteps?.at(-1);
    if (typeof final !== 'string') expect(final?.apiCall).toBeUndefined();
    else expect(final).toContain('Groq API');
  });

  it('still never produces a terminal action of type api-call from NL', () => {
    const d = parseAgentNL(
      'まずパープレのAPIを呼んでニュースを検索して、次に要約して、最後に保存して',
    );
    expect(d.action.type).not.toBe('api-call');
  });
});

// 2026-07-24 on-device finding: "@agent 来週あたりから毎朝ニュースをチェックして"
// resolved the schedule correctly (daily 08:00, from 朝) but silently ignored
// "来週あたりから" (the agent fired starting tomorrow instead of next week) AND
// leaked the leftover phrase into the derived name/prompt. parseStartNotBefore
// is the fix for the first half; the NAME_STRIP_RE / derivePrompt updates fix
// the second half. `now` is injected throughout so every assertion is
// deterministic regardless of the actual date the suite runs on.
describe('parseStartNotBefore — narrow start-date anchor whitelist', () => {
  // Friday, 2026-07-24 09:00 local.
  const FRI = new Date(2026, 6, 24, 9, 0, 0);
  // A `now` that IS already a Monday, to exercise the "next week never
  // silently means today" rule.
  const MON = new Date(2026, 6, 20, 9, 0, 0);

  function expectMidnightOn(ms: number | null, y: number, m: number, d: number) {
    expect(ms).not.toBeNull();
    const dt = new Date(ms as number);
    expect(dt.getFullYear()).toBe(y);
    expect(dt.getMonth()).toBe(m); // 0-indexed, matches Date's own convention
    expect(dt.getDate()).toBe(d);
    expect(dt.getHours()).toBe(0);
    expect(dt.getMinutes()).toBe(0);
    expect(dt.getSeconds()).toBe(0);
  }

  it.each(['来週あたりから', '来週くらいから', '来週から'])(
    'JP "%s" → the upcoming Monday 00:00 (Friday `now`)',
    (phrase) => {
      expectMidnightOn(parseStartNotBefore(`${phrase}毎朝ニュースをチェックして`, FRI), 2026, 6, 27);
    },
  );

  it('an already-Monday `now` resolves to the FOLLOWING Monday, not today', () => {
    expectMidnightOn(parseStartNotBefore('来週からニュースをチェックして', MON), 2026, 6, 27);
  });

  it.each(['来月あたりから', '来月くらいから', '来月から'])(
    'JP "%s" → the 1st of next month 00:00',
    (phrase) => {
      expectMidnightOn(parseStartNotBefore(`${phrase}ニュースをチェックして`, FRI), 2026, 7, 1);
    },
  );

  it('JP "明日から" → tomorrow 00:00', () => {
    expectMidnightOn(parseStartNotBefore('明日からニュースをチェックして', FRI), 2026, 6, 25);
  });

  it('JP "25日から" (not yet passed this month) → this month, the 25th, 00:00', () => {
    expectMidnightOn(parseStartNotBefore('25日からニュースをチェックして', FRI), 2026, 6, 25);
  });

  it('JP "20日から" (already passed this month) → next month, the 20th, 00:00', () => {
    expectMidnightOn(parseStartNotBefore('20日からニュースをチェックして', FRI), 2026, 7, 20);
  });

  it('JP "31日から" rolling over a 30-day month → null, never a silently-wrong date', () => {
    const JUNE_1 = new Date(2026, 5, 1, 9, 0, 0); // June has 30 days
    expect(parseStartNotBefore('31日からニュースをチェックして', JUNE_1)).toBeNull();
  });

  it.each(['starting next week', 'from next week'])(
    'EN "%s" → the upcoming Monday 00:00',
    (phrase) => {
      expectMidnightOn(parseStartNotBefore(`${phrase} check the news`, FRI), 2026, 6, 27);
    },
  );

  it.each(['starting next month', 'from next month'])(
    'EN "%s" → the 1st of next month 00:00',
    (phrase) => {
      expectMidnightOn(parseStartNotBefore(`${phrase} check the news`, FRI), 2026, 7, 1);
    },
  );

  it.each(['starting tomorrow', 'from tomorrow'])(
    'EN "%s" → tomorrow 00:00',
    (phrase) => {
      expectMidnightOn(parseStartNotBefore(`${phrase} check the news`, FRI), 2026, 6, 25);
    },
  );

  it('EN matching is case-insensitive', () => {
    expectMidnightOn(parseStartNotBefore('Starting Next Week check the news', FRI), 2026, 6, 27);
  });

  // ── Negative cases: ordinary schedule/recurrence text must NOT be mistaken
  // for a start-date phrase — the two are separate concepts. ──
  it('a bare weekly recurrence ("毎週月曜に") is not mistaken for a start-date phrase', () => {
    expect(parseStartNotBefore('毎週月曜にニュースをまとめて', FRI)).toBeNull();
  });

  it('"来週の月曜に" (weekday-qualified, no から) is NOT matched — distinct from "来週から"', () => {
    // parseSchedule's own weekday parsing already owns this shape (a stated
    // recurrence day); it must never collide with the start-date whitelist.
    expect(parseStartNotBefore('来週の月曜にニュースをまとめて', FRI)).toBeNull();
  });

  it('"月曜日から" (explicit weekday-based start) is deliberately out of scope this pass', () => {
    expect(parseStartNotBefore('月曜日からニュースをまとめて', FRI)).toBeNull();
  });

  it('no whitelisted phrase at all → null', () => {
    expect(parseStartNotBefore('毎朝ニュースをチェックして', FRI)).toBeNull();
  });
});

describe('parseAgentNL — startNotBefore wiring + prompt/name stripping (2026-07-24 on-device finding)', () => {
  const REPRO = '来週あたりから毎朝ニュースをチェックして';

  it('extracts a startNotBefore anchor from the utterance', () => {
    const d = parseAgentNL(REPRO);
    expect(d.startNotBefore).toBeDefined();
    expect(typeof d.startNotBefore).toBe('number');
  });

  it('the schedule itself still resolves to daily 08:00 (the 朝 default), confident + assumed', () => {
    const d = parseAgentNL(REPRO);
    expect(d.schedule).toBe('0 8 * * *');
    expect(d.scheduleConfident).toBe(true);
    expect(d.scheduleAssumed).toBe(true);
  });

  it('strips the start-date clause out of the derived name — no more "来週あたりから" leak', () => {
    const d = parseAgentNL(REPRO);
    expect(d.name).not.toContain('来週');
    expect(d.name).not.toContain('から');
    expect(d.name).toContain('ニュース');
  });

  it('strips the start-date clause out of the derived prompt, keeping the task', () => {
    const d = parseAgentNL(REPRO);
    expect(d.prompt).not.toContain('来週');
    expect(d.prompt).not.toContain('から');
    expect(d.prompt).toContain('ニュース');
    expect(d.prompt).toContain('チェック');
  });

  it('an utterance with no start-date phrase leaves startNotBefore undefined', () => {
    expect(parseAgentNL('毎朝ニュースをチェックして').startNotBefore).toBeUndefined();
  });

  it('the G6 pipeline-preset return site also carries startNotBefore', () => {
    const d = parseAgentNL('来週あたりから天文学のパイプライン');
    expect(d.startNotBefore).toBeDefined();
    expect(d.orchestrationSteps?.length).toBe(4);
  });
});

// ── 2026-07-24 proactive fuzz sweep ─────────────────────────────────────────
// Systematic combination of schedule families x action families x topic
// placement x start-date anchors x memory/multi-step markers, looking for the
// SAME class of bug the two live on-device findings above were: a narrow
// hand-picked regex that silently mishandles one more realistic phrasing.
// Two more real bugs were found and FIXED (both narrow, digit/char-class-
// anchoring fixes mirroring an already-established convention elsewhere in
// this same file — see the fix comments at their source sites). Several more
// gaps were found and are documented-but-NOT-fixed here because closing them
// would need a real design call (a new regex family, not a narrow tightening)
// — see each block's comment for why.
describe('parseAgentNL — fuzz sweep findings (2026-07-24)', () => {
  describe('FIXED: bare 時 inside an unrelated topic word was eaten as if it were the schedule time', () => {
    // Root cause: derivePrompt's schedule-clause-strip regexes matched a BARE
    // "時" with no digit requirement (unlike NAME_STRIP_RE's equivalent token,
    // which already required '\d+\s*時...'). Once the schedule resolved via a
    // bare time-of-day WORD default (毎朝/毎週+朝/夜/昼/... , see
    // TIME_OF_DAY_DEFAULTS) with no digit anywhere in the text, the lazy
    // scan's FIRST "時" match was often inside an ordinary topic noun
    // (時間/時々/時給/時計/一時/当時 — all common words), truncating the
    // prompt right there and destroying real task content. Fixed by requiring
    // \d{1,2}\s* immediately before 時 in both affected regexes (the base
    // marker strip and the leading-single-weekday-clause strip) — narrows
    // matches only, since every legitimate schedule time in this codebase is
    // always digit-prefixed ("8時", "20時30分").
    it('毎週+time-of-day-word schedule: topic containing 時間 (time/hours) survives intact', () => {
      const d = parseAgentNL('毎週土曜の夜に読書の時間を作って');
      expect(d.schedule).toBe('0 21 * * 6');
      expect(d.scheduleAssumed).toBe(true);
      // Was 'unstripped but NOT truncated' before the bare-time-of-day-word
      // marker strip below (2026-07-24 gap 1) landed — now fully stripped,
      // same as the digit-time case, since both fixes together close every
      // known way this exact clause used to leak/truncate.
      expect(d.prompt).toBe('読書の時間を作って');
      expect(d.prompt).toContain('読書の時間を作って');
    });

    it('bare leading weekday (no 毎週 marker) + topic containing 時間: same protection', () => {
      const d = parseAgentNL('月曜の朝に読書の時間を作って');
      expect(d.prompt).toContain('読書の時間を作って');
      expect(d.prompt).not.toBe('間を作って'); // the actual pre-fix output
    });

    it.each([
      ['毎日夜に食事の時間を教えて', '食事の時間を教えて'], // 時間 = "time"
      ['毎朝時々ニュースをチェックして', '時々ニュースをチェックして'], // 時々 = "sometimes"
      ['毎朝当時の記録を集めて', '当時の記録を集めて'], // 当時 = "at that time"
      ['毎日夜に時給の計算をして', '時給の計算をして'], // 時給 = "hourly wage"
      ['毎日昼に時計の修理を依頼して', '時計の修理を依頼して'], // 時計 = "clock"
      ['毎週月曜の朝に作業時間を記録して', '作業時間を記録して'], // 作業時間 = "work hours"
    ])('%s: a 時-containing topic word is never truncated', (u, mustContain) => {
      const d = parseAgentNL(u);
      expect(d.scheduleConfident).toBe(true);
      expect(d.prompt).toContain(mustContain);
    });

    it('control: an explicit digit time is completely unaffected and still strips cleanly', () => {
      const d = parseAgentNL('毎日8時に読書の時間を作って');
      expect(d.schedule).toBe('0 8 * * *');
      expect(d.prompt).toBe('読書の時間を作って');
    });
  });

  describe('FIXED: a URL directly adjacent to JP text (no space) leaked into the extracted webhookUrl', () => {
    // Root cause: URL_RE's negated character class excluded whitespace and a
    // few JP punctuation marks, but not JP script itself — so
    // "https://example.com/hookにPOSTして" (a very plausible no-space mobile/
    // voice-dictation phrasing) matched "https://example.com/hookにPOSTして"
    // as the "URL" in its entirety. This corrupted the ACTUAL outbound
    // webhook target the agent would POST to (not just a display string) —
    // more severe than the two on-device findings, since it silently breaks
    // real network dispatch. Fixed by excluding the common JP script ranges
    // from the URL char class, narrowing matches only (every URL this app
    // needs to support is ASCII).
    it('a URL with no separating space before a trailing JP verb no longer swallows the JP text', () => {
      const d = parseAgentNL('毎日8時にhttps://example.com/hookにPOSTして');
      expect(d.action.type).toBe('webhook');
      if (d.action.type === 'webhook') {
        expect(d.action.webhookUrl).toBe('https://example.com/hook');
        expect(d.action.webhookUrl).not.toContain('にPOSTして');
      }
    });

    it('also fixed inside the daily-multi (colon-time) phrasing', () => {
      const d = parseAgentNL('毎日朝8:00と夜21:00にhttps://example.com/hookにPOSTして');
      expect(d.action.type).toBe('webhook');
      if (d.action.type === 'webhook') expect(d.action.webhookUrl).toBe('https://example.com/hook');
    });

    it('control: the pre-existing spaced phrasing (already passing) is unaffected', () => {
      const d = parseAgentNL('毎日8時に https://example.com/hook にPOSTして');
      expect(d.action.type).toBe('webhook');
      if (d.action.type === 'webhook') expect(d.action.webhookUrl).toBe('https://example.com/hook');
    });
  });

  describe('FIXED: bare time-of-day-word schedules never stripped their marker clause from the prompt at all', () => {
    // Distinct from (and milder than) the 時-eating bug above: when the
    // schedule resolves via a bare time-of-day WORD default (毎朝/毎週+朝
    // etc.) AND the remaining text has no digit-time/interval token at all to
    // anchor a strip on, NONE of derivePrompt's digit-anchored marker-strip
    // regexes matched (they all require a trailing 時/分-interval token
    // paired with the marker), so the schedule phrase was never removed —
    // verbose but not corrupting. Fixed with a new strip gated STRICTLY
    // behind schedule.assumedTimeOfDay, so it can only ever fire in exactly
    // the resolved-via-bare-word case; the specific JP word it looks for is
    // read back off schedule.suggestedTime via TIME_OF_DAY_ASSUMPTION_LABEL
    // (the same table parseSchedule itself used to resolve the default),
    // not a loose union — so it can't accidentally consume an unrelated
    // occurrence of a different time-of-day word elsewhere in the sentence.
    // Anchored to the STRING START, mirroring every other leading-clause
    // strip in this function.
    it('毎朝十分に休憩を取るようにして: schedule resolves (assumed 08:00) and "毎朝" is now stripped from the prompt', () => {
      const d = parseAgentNL('毎朝十分に休憩を取るようにして');
      expect(d.scheduleConfident).toBe(true);
      expect(d.scheduleAssumed).toBe(true);
      expect(d.prompt).toBe('十分に休憩を取るようにして'); // was '毎朝十分に休憩を取るようにして' pre-fix
    });

    it('毎週土曜の夜に読書の時間を作って: the marker+weekday+bare-word clause is now fully stripped', () => {
      const d = parseAgentNL('毎週土曜の夜に読書の時間を作って');
      expect(d.prompt).not.toContain('毎週土曜の夜に'); // was left un-stripped pre-fix
      expect(d.prompt).toBe('読書の時間を作って');
    });

    it.each([
      ['毎日夜に食事の時間を教えて', '食事の時間を教えて'],
      ['毎日昼に時計の修理を依頼して', '時計の修理を依頼して'],
      ['毎日深夜にログを集計して', 'ログを集計して'],
      ['毎日夕方にニュースをまとめて', 'ニュースをまとめて'],
    ])('%s: strips down to exactly %s', (u, expected) => {
      const d = parseAgentNL(u);
      expect(d.scheduleAssumed).toBe(true);
      expect(d.prompt).toBe(expected);
    });

    it('control: a daily marker with NO time-of-day word at all (unconfident schedule) is unaffected — the new strip never fires', () => {
      const d = parseAgentNL('毎日ニュースをまとめて');
      expect(d.scheduleConfident).toBe(false);
      expect(d.scheduleAssumed).toBeUndefined();
      expect(d.prompt).toBe('毎日ニュースをまとめて'); // untouched, same as before this fix
    });

    it('control: explicit digit time ("毎朝7時") is completely unaffected — the new strip is gated behind assumedTimeOfDay only', () => {
      const d = parseAgentNL('毎朝7時にニュースをまとめて');
      expect(d.scheduleAssumed).toBeUndefined();
      expect(d.prompt).toBe('ニュースをまとめて');
    });
  });

  describe('FIXED: a pure interval schedule ("N分ごとに…") never stripped its own clause from the prompt', () => {
    // Distinct root cause from the two gaps above: derivePrompt's base
    // marker-strip regex only fires when one of the daily/weekly RECURRENCE
    // markers (毎日|毎朝|毎晩|毎夕|毎週|每週|日次) is present — a bare interval
    // phrase like "15分ごとに" or "2時間ごとに" carries NO such marker at all,
    // so the regex never even attempted to match it, and the interval clause
    // was never removed from the prompt. Fixed with new regexes anchored to
    // the STRING START, requiring the exact digit-prefixed interval token
    // (mirroring parseSchedule's own intervalJp/hourIntervalJp regexes) — a
    // marker-led utterance never starts with a bare digit, so these are a
    // guaranteed no-op for every already-passing marker case (narrowing
    // only).
    it('15分ごとに… (pure interval, no 毎日/毎朝 marker) now strips the interval clause from the prompt', () => {
      const d = parseAgentNL('15分ごとにコマンド実行して結果を保存');
      expect(d.schedule).toBe('*/15 * * * *');
      expect(d.scheduleConfident).toBe(true);
      expect(d.prompt).toBe('コマンド実行して結果を保存'); // was '15分ごとにコマンド実行して結果を保存' pre-fix
    });

    it('this is the SAME already-passing schedule test as "parseAgentNL — interval" above, now also checking .prompt', () => {
      const d = parseAgentNL('15分ごとにポートをチェックして');
      expect(d.schedule).toBe('*/15 * * * *'); // pre-existing assertion, still true
      expect(d.prompt).toBe('ポートをチェックして'); // was left un-stripped pre-fix
    });

    it('2時間ごとに… (hour interval) is also stripped', () => {
      const d = parseAgentNL('2時間ごとにバックアップして');
      expect(d.schedule).toBe('0 */2 * * *');
      expect(d.prompt).toBe('バックアップして');
    });

    it('control: an out-of-range interval (unconfident schedule) is unaffected — derivePrompt never enters the confident branch', () => {
      const d = parseAgentNL('90分ごとに実行して');
      expect(d.scheduleConfident).toBe(false);
      expect(d.prompt).toBe('90分ごとに実行して'); // untouched, same as before this fix
    });
  });

  describe('FIXED: schedule:"once" (once-now) could still carry a startNotBefore anchor from the same utterance', () => {
    // A user typing a self-contradictory combination ("今すぐ来月から…" —
    // literally "right now, starting next month...") is unlikely but
    // plausible (e.g. dictating a correction mid-sentence). parseStartNotBefore
    // and parseSchedule's once-now branch are independent detectors that both
    // scan the same raw text, so both could fire on the same utterance. The
    // schedule correctly resolves to the immediate 'once' sentinel and the
    // prompt is correctly cleaned of both leading clauses (no crash, no
    // garbage prompt), but draft.startNotBefore used to stay populated on a
    // draft whose schedule is 'once' — a value that is meaningless for an
    // immediate one-shot run. Worse than latent-harmless: it risked a real
    // downstream bug — lib/agent-plan-summary.ts's next-fire-line branch
    // calls decodeCron(draft.schedule) whenever startNotBefore is set and
    // still in the future, and decodeCron('once') is not a real cron shape.
    // Fixed by clearing startNotBefore whenever the resolved schedule is
    // 'once' (narrowing only — every other schedule shape is unaffected).
    it('今すぐ来月から毎朝ニュースをチェックして: schedule=once, startNotBefore now cleared', () => {
      const d = parseAgentNL('今すぐ来月から毎朝ニュースをチェックして');
      expect(d.schedule).toBe('once');
      expect(d.scheduleConfident).toBe(true);
      expect(d.startNotBefore).toBeUndefined(); // was toBeDefined() pre-fix
      expect(d.prompt).toBe('毎朝ニュースをチェックして'); // prompt itself unaffected by this fix
    });

    it('今すぐ来週あたりからバックアップして: same combination, EN-schedule-agnostic repro', () => {
      const d = parseAgentNL('今すぐ来週あたりからバックアップして');
      expect(d.schedule).toBe('once');
      expect(d.startNotBefore).toBeUndefined();
    });

    it('control: a genuine (non-once) deferred-start schedule still carries startNotBefore — the fix is scoped to \'once\' only', () => {
      const d = parseAgentNL('来週あたりから毎朝ニュースをチェックして');
      expect(d.schedule).toBe('0 8 * * *');
      expect(d.schedule).not.toBe('once');
      expect(d.startNotBefore).toBeDefined();
    });
  });

  describe('OBSERVATIONAL (safe direction, no test needed to fail): a bare weekday-run + time-of-day WORD (no digit) never resolves', () => {
    // "火・金の朝に読書の時間を作って" — the bare-separator-run weekday
    // detector (parseSchedule's `runs` regex) requires the weekday run to
    // lead DIRECTLY into a DIGIT time (`\d{1,2}\s*[:時]`), by design (see its
    // own doc comment — this is what disambiguates a real schedule from an
    // element-list like 火・水). A single 曜-qualified weekday (jpQualified)
    // has no such adjacency requirement and DOES get the TIME_OF_DAY_DEFAULTS
    // fallback. This asymmetry means a bare multi-day run combined with a
    // bare time-of-day WORD (no digit) never resolves to a confident
    // schedule — but it fails in the SAFE direction (forces manual selection,
    // never silently wrong), so this is recorded as a known gap, not a bug.
    it('火・金の朝に読書の時間を作って stays unconfident rather than silently guessing Tue/Fri', () => {
      const d = parseAgentNL('火・金の朝に読書の時間を作って');
      expect(d.scheduleConfident).toBe(false);
      expect(d.schedule).toBeNull();
    });
  });

  describe('OBSERVATIONAL (pre-existing, unrelated to the の-fix): deriveName can mangle a word whose kanji/kana happens to contain a collapsed particle', () => {
    // NOT caused by tonight's の-fix (の is not involved here) — the collapse
    // class `/[にをのはがでへと、。,.\s]+/g` already included に before tonight,
    // and a word like について ("about") contains に as its first character,
    // so a bare single-char collapse strips it mid-word: "…について…" →
    // "…ついて…" (not a real word). Confirmed harmless for the specific
    // cases the task asked to double check (今日の主要ニュース / 日本の金融
    // ニュース / GitHubのIssue / TypeScriptの最新情報 all still read fine —
    // see below), but につ-initial words like について/について調べて do lose
    // their meaning in the display name. This is a pre-existing, deeper
    // architectural limitation of deriveName's blunt per-character particle
    // collapse (not this fix's narrow scope) — documented, not fixed.
    it('のfix does not regress the topic-preserving cases the task asked to double-check', () => {
      expect(parseAgentNL('今日の主要ニュースを出典付きで3つ集めて').name).toContain('今日');
      expect(parseAgentNL('日本の金融ニュースをまとめて').name).toContain('日本');
      expect(parseAgentNL('GitHubのIssueをまとめて').name).toContain('GitHub');
      expect(parseAgentNL('GitHubのIssueをまとめて').name).toContain('Issue');
      expect(parseAgentNL('TypeScriptの最新情報を教えて').name).toContain('TypeScript');
      expect(parseAgentNL('TypeScriptの最新情報を教えて').name).toContain('最新情報');
    });

    it('but "について" (about) loses its に to the (pre-existing) particle collapse — display-name-only, prompt is unaffected', () => {
      const d = parseAgentNL('AIの活用について毎日8時にまとめて');
      expect(d.name).not.toContain('について'); // the actual (imperfect) current behavior
      expect(d.name).toContain('活用'); // the core topic word itself still survives
      expect(d.prompt).toContain('について'); // prompt (full-fidelity task text) is NOT affected, only the display name
    });
  });

  describe('deriveName — no cosmetic truncation of the persisted name (2026-08-13 on-device QA finding)', () => {
    // Root cause: deriveName used to hard-truncate the STORED agent.name at
    // 28 chars with a trailing "…", but that name is also the identity
    // `@agent run/stop/delete/history/edit <name>` must match against (see
    // lib/agent-manager.ts's resolveAgentByNameLoose and its own test
    // coverage in agent-manager-name-resolution.test.ts). A name copied off
    // the Sidebar (which applies its OWN separate numberOfLines={1} display
    // ellipsis) rarely lined up byte-for-byte with the already-truncated
    // stored name either. Fix: stop truncating for cosmetic reasons here —
    // display-only shortening belongs in the UI layer.
    it('a long utterance no longer produces a name truncated with a trailing "…"', () => {
      const d = parseAgentNL('when I get a notification from Gmail, notify me with a summary');
      expect(d.name).not.toMatch(/…$/);
      expect(d.name.toLowerCase()).toContain('notification');
      expect(d.name.toLowerCase()).toContain('summary');
    });

    it('a long Japanese utterance is likewise kept whole (no "…" cut)', () => {
      const d = parseAgentNL('今日の主要ニュースと株式市場の動向と為替レートをまとめて詳しく報告して出典付きでレポートを作成して');
      expect(d.name).not.toMatch(/…$/);
    });

    it('a short utterance is completely unaffected (no regression)', () => {
      expect(parseAgentNL('今日の主要ニュースを出典付きで3つ集めて').name).not.toMatch(/…$/);
    });

    it('an extreme/degenerate-length input is still bounded by the safety cap (not unbounded)', () => {
      // A run with no NAME_STRIP_RE-stoppable tokens at all — the safety cap
      // (not a cosmetic truncation) is the only thing limiting this.
      const longWord = 'あ'.repeat(500);
      const d = parseAgentNL(`${longWord}をメモして`);
      expect(d.name.length).toBeLessThanOrEqual(200);
    });
  });

  describe('deriveName — secret redaction (2026-07-27 on-device finding, bug: plaintext key in saved note)', () => {
    // Built at runtime (not a literal template) so repository secret scanning
    // does not flag this test fixture as a live credential.
    const FAKE_SECRET = ['sk-test-', '1234567890abcdef'].join('');

    it('does not carry a raw API-key-shaped substring into the auto-derived display name (exact on-device repro utterance)', () => {
      const d = parseAgentNL(`今すぐ、「API key: ${FAKE_SECRET}」という内容でメモを作成して`);
      expect(d.name).not.toContain(FAKE_SECRET);
      // the derived name still names an editable, non-empty label — this is a
      // redaction fix, not a "reject the task" fix.
      expect(d.name.length).toBeGreaterThan(0);
    });

    it('the full-fidelity prompt (what the agent actually writes into the note) is UNCHANGED — only the display name/filename surface is redacted', () => {
      const d = parseAgentNL(`今すぐ、「API key: ${FAKE_SECRET}」という内容でメモを作成して`);
      expect(d.prompt).toContain(FAKE_SECRET);
    });

    it('redacts other provider key shapes too (Anthropic, Google) via the same shared pattern list', () => {
      const fakeAnthropic = ['sk-ant-', 'abcdefghijklmnopqrstuvwxyz123456'].join('');
      const fakeGoogle = ['AI', 'za', 'abcdefghijklmnopqrstuvwxyz123456789'].join('');
      expect(parseAgentNL(`${fakeAnthropic} をメモして`).name).not.toContain(fakeAnthropic);
      expect(parseAgentNL(`${fakeGoogle} をメモして`).name).not.toContain(fakeGoogle);
    });

    it('leaves ordinary utterances with no secret-shaped substring unaffected (no regression)', () => {
      expect(parseAgentNL('今日の主要ニュースを出典付きで3つ集めて').name).toContain('今日');
    });
  });
});

describe('parseAgentNL — named engines', () => {
  it.each([
    ['agyで今日のAIニュースを3行に要約して', '今日のAIニュースを3行に要約して'],
    ['Using Antigravity, summarize the top AI news in 3 lines', 'Summarize the top AI news in 3 lines'],
  ])('a tool Shelly does not know is never picked: %s', (text, baseline) => {
    const d = parseAgentNL(text);
    expect(d.tool).toEqual(parseAgentNL(baseline).tool);
    expect(d.toolExplicit).toBeUndefined();
    expect(d.orchestrationSteps).toBeUndefined();
  });

  it('an unknown tool in one step leaves that step unpinned and the others as named', () => {
    const [s0, s1] = parseAgentNL('Antigravityで今日のAIニュースを集めて、ローカルLLMで3行に要約して').orchestrationSteps!;
    expect(typeof s0 === 'string' || s0.tool === undefined).toBe(true);
    expect(typeof s1 !== 'string' && s1.tool).toEqual({ type: 'local' });
  });

  it.each([
    ['Codex', 'codex'],
    ['Claude Code', 'claude'],
  ])('%s pins its step', (name, cli) => {
    const [s0] = parseAgentNL(`${name}でリポジトリのテストを実行して、ローカルLLMで結果を要約して`).orchestrationSteps!;
    expect(typeof s0 !== 'string' && s0.tool).toEqual({ type: 'cli', cli });
  });
});
