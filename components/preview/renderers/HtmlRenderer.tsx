import React, { memo, useMemo } from 'react';
import { StyleSheet } from 'react-native';
import { WebView } from 'react-native-webview';

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;">`;

// CSP does not cover navigation, so a page could send the user elsewhere on open.
const META_REFRESH = /<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh[^>]*>/gi;

export function wrapHtmlWithCSP(html: string): string {
  const raw = html.replace(META_REFRESH, '');
  if (raw.includes('<head>')) return raw.replace('<head>', `<head>${CSP_META}`);
  if (raw.includes('<html>')) return raw.replace('<html>', `<html><head>${CSP_META}</head>`);
  return `<html><head>${CSP_META}</head><body>${raw}</body></html>`;
}

export const refuseNavigation = ({ url }: { url: string }) => url === 'about:blank';

type Props = { html: string };

export const HtmlRenderer = memo(function HtmlRenderer({ html }: Props) {
  const safeHtml = useMemo(() => wrapHtmlWithCSP(html), [html]);
  return (
    <WebView
      source={{ html: safeHtml }}
      style={styles.webview}
      javaScriptEnabled={false}
      domStorageEnabled={false}
      // A URL outside originWhitelist is handed to the system browser, so allow
      // all here and refuse every navigation below: this is a file viewer.
      originWhitelist={['*']}
      onShouldStartLoadWithRequest={refuseNavigation}
    />
  );
});

const styles = StyleSheet.create({
  webview: { flex: 1, backgroundColor: 'transparent' },
});
