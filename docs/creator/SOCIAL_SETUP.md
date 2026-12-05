# Social publishing setup (official APIs only)

Creator publishes only through each platform's official OAuth API. Nothing is
posted until a user presses **Publish now** or approves a schedule. Until a
platform's keys are set, its card in **Social Accounts** shows the variable
names and the exact redirect URI to register.

Redirect URI for every platform: `https://<your site>/api/creator-social/callback/<platform>`
(the screen shows the full value). Put keys in the server environment, never in git.

| Platform | Server variables | Where to create the app | Review needed before public use |
|---|---|---|---|
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | TikTok for Developers → Content Posting API | Yes: audit for public posting; unaudited apps post as private only |
| Instagram | `INSTAGRAM_CLIENT_ID`, `INSTAGRAM_CLIENT_SECRET` | Meta for Developers → Instagram API with Instagram Login | Yes: App Review for `instagram_business_content_publish`; Business/Creator accounts only |
| Facebook Pages | `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET` | Meta for Developers | Yes: `pages_manage_posts` |
| YouTube | `GOOGLE_YOUTUBE_CLIENT_ID`, `GOOGLE_YOUTUBE_CLIENT_SECRET` | Google Cloud Console → YouTube Data API v3 | Yes: OAuth verification + API audit (unverified projects upload as private) |
| Pinterest | `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET` | Pinterest Developers | Yes: Standard access |
| X | `X_CLIENT_ID`, `X_CLIENT_SECRET` | X Developer Portal (OAuth 2.0, PKCE) | Paid API tier needed for posting |
| Reddit | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | reddit.com/prefs/apps (web app) | Follow subreddit rules and Reddit's API terms |

Also set `CREATOR_PUBLIC_URL` to the public site address when it differs from the auth URL.

## How it behaves
- Tokens are encrypted (AES-256-GCM) at rest and erased on disconnect.
- OAuth `state` is stored hashed, single-use and short-lived; X uses PKCE.
- Each platform's limits (caption length, media type, image count) are checked
  before publishing; failures are shown per account and can be retried.
- Analytics only show numbers the platform reports.
- A **Sandbox** provider exists outside production for end-to-end testing; it
  never contacts any platform and is hidden in production.

## Needs the owner
Creating developer apps, passing each platform's review and (for X) paying for
API access are the owner's decisions and cannot be done by Creator.
