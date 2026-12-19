/**
 * Detects embedded in-app browsers whose WebView cookie jar is isolated from
 * the device's system browser. OAuth flows that hand off to the system browser
 * lose their state cookie across that boundary.
 */
const IN_APP_BROWSER_PATTERN =
  /\b(?:Twitter for iP(?:hone|ad)|TwitterAndroid|FBAN|FBAV|FB_IAB|Instagram|LinkedInApp|MicroMessenger|Snapchat)\b|\sLine\/\d|;\s*wv[;)]/

export const IN_APP_BROWSER_NOTICE = 'Google sign-in may not finish inside this app. Open this page in your browser.'

export function isInAppBrowser(userAgent: string): boolean {
  return IN_APP_BROWSER_PATTERN.test(userAgent)
}
