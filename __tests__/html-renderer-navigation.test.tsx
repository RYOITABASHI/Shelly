import { refuseNavigation, wrapHtmlWithCSP } from '@/components/preview/renderers/HtmlRenderer';

jest.mock('react-native-webview', () => ({ WebView: 'WebView' }));

it('drops automatic redirects and always adds the CSP', () => {
  const out = wrapHtmlWithCSP('<head><META content="0;url=https://example.com" HTTP-EQUIV=\'refresh\'></head><p>hi</p>');
  expect(out).not.toMatch(/refresh/i);
  expect(out).toContain('Content-Security-Policy');
  expect(out).toContain('<p>hi</p>');
});

it('refuses every navigation away from the file', () => {
  expect(refuseNavigation({ url: 'about:blank' })).toBe(true);
  for (const url of ['https://example.com', 'intent://x#Intent;end', 'file:///sdcard/a']) {
    expect(refuseNavigation({ url })).toBe(false);
  }
});
