import { summarizeAgentDraftAsText } from '@/lib/agent-plan-summary';
import { parseAgentNL, parseSchedule } from '@/lib/agent-nl-parser';

// "毎晩2時" was registered as 14:00 and "every night at 11" as 11:00.
describe('hours said together with "night"', () => {
  it.each([
    ['毎晩0時に', '0 0 * * *'],
    ['毎晩2時に', '0 2 * * *'],
    ['毎晩4時に', '0 4 * * *'],
    ['毎晩5時に', '0 17 * * *'],
    ['毎晩9時に', '0 21 * * *'],
    ['毎晩12時に', '0 0 * * *'],
    ['毎晩23時に', '0 23 * * *'],
    ['毎日夜8時に', '0 20 * * *'],
    ['毎日昼1時に', '0 13 * * *'],
    ['毎日朝8時と夜9時に', '0 8,21 * * *'],
    ['every night at 2', '0 2 * * *'],
    ['every night at 2am', '0 2 * * *'],
    ['every night at 11', '0 23 * * *'],
    ['every night at 12:30', '30 0 * * *'],
    ['every evening at 6', '0 18 * * *'],
    ['nightly at 2am', '0 2 * * *'],
    ['every day at 8', '0 8 * * *'],
    ['今夜2時に', '@at 2:00'],
    ['今夜9時に', '@at 21:00'],
    ['明日の夜2時に', '@at 2:00 +1'],
    ['明日の夜9時に', '@at 21:00 +1'],
    ['tonight at 2', '@at 2:00'],
    ['tonight at 9', '@at 21:00'],
    ['tomorrow night at 9', '@at 21:00 +1'],
    ['this afternoon at 3', '@at 15:00'],
  ])('%s → %s', (text, expected) => {
    expect(parseSchedule(`${text} run the check`).schedule).toBe(expected);
  });

  it.each([
    ['毎週金曜の夜2時に確認して', '0 2 * * 5'],
    ['毎週土曜の夜12時に確認して', '0 0 * * 6'],
    ['毎週金曜の夜9時に確認して', '0 21 * * 5'],
    ['every Friday night at 11, check the logs', '0 23 * * 5'],
    ['every Friday night at 2, check the logs', '0 2 * * 5'],
    ['Every Monday at 9, check the job that runs nightly at 2', '0 9 * * 1'],
    ['Every Monday, check the backup that runs nightly at 2', '0 2 * * 1'],
  ])('weekly: %s → %s', (text, expected) => {
    expect(parseSchedule(text).schedule).toBe(expected);
  });

  // The night word belongs to another time or to the task.
  it.each([
    ['every morning at 7 and every night at 11, check the logs', '0 7,23 * * *'],
    ['every morning at 7, every night at 11, check the logs', '0 7,23 * * *'],
    ['every morning at 9, every night backup report: summarize it', '0 9 * * *'],
    ['every morning at 7, check the backup that runs every night', '0 7 * * *'],
    ['every day at 9, summarize the job that runs every night', '0 9 * * *'],
    ['every evening at 6 and every morning at 7 write', '0 7,18 * * *'],
    ['今日12時に今晩の献立を考えて', '@at 12:00'],
    ['明日12時に、今夜の予定をまとめて', '@at 12:00 +1'],
    ["tomorrow at 12, summarize last night's alerts", '@at 12:00 +1'],
    ["tomorrow at 9, summarize last night's alerts", '@at 9:00 +1'],
    ['明日10時に、昨夜2時のエラーを調べて', '@at 10:00 +1'],
    ['明日2時に、夜8時の会議の準備をして', '@at 2:00 +1'],
  ])('not a night hour: %s → %s', (text, expected) => {
    expect(parseSchedule(text).schedule).toBe(expected);
  });

  it('the confirmation says that a small hour on a named day is before dawn', () => {
    expect(summarizeAgentDraftAsText(parseAgentNL('毎週金曜の夜2時に、Codexで ~/demo を確認して'))).toContain('夜明け前');
    expect(summarizeAgentDraftAsText(parseAgentNL('毎週金曜の夜9時に、Codexで ~/demo を確認して'))).not.toContain('夜明け前');
  });
});
