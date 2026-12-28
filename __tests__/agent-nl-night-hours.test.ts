import { parseSchedule } from '@/lib/agent-nl-parser';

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
    ['明日の夜2時に', '@at 2:00 +2'],
    ['明日の夜9時に', '@at 21:00 +1'],
    ['tonight at 2', '@at 2:00'],
    ['tonight at 9', '@at 21:00'],
    ['tomorrow night at 9', '@at 21:00 +1'],
    ['this afternoon at 3', '@at 15:00'],
  ])('%s → %s', (text, expected) => {
    expect(parseSchedule(`${text} run the check`).schedule).toBe(expected);
  });
});
