# Gmail Domain Contact Tracker (Local, Encrypted)

A personal Chrome extension (Manifest V3, vanilla JS, no build step) that indexes **who has emailed you, grouped by root domain**, stores it **encrypted in your browser**, and reminds you about **other people at the same domain** when you open a thread or write to someone.

> Emailing `mike@acme.com`? → "1 other contact at @acme.com has emailed you before: Karen Page `<karen@acme.com>` (4 emails, last seen May 2022) — **Copy** / **Add to Cc**"

No servers, no analytics, no cloud database. The only network traffic is between your browser and Google's own Gmail API, and only when you press **Sync**.

---

## 1. Load the extension (to get its ID)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `gmail-domain-tracker/` folder.
4. Copy the **ID** shown on the extension card (32 letters, e.g. `abcdefghijklmnopabcdefghijklmnop`).

Unpacked extension IDs are derived from the folder path. **Keep the folder where it is**, or the ID (and your OAuth client) will stop matching.

Live capture, the in-Gmail card, search, and website badges work right away. Only the full-history **Sync** needs the OAuth setup below.

## 2. Google Cloud OAuth setup (Testing mode, ~5 minutes)

1. Go to <https://console.cloud.google.com/> → create a new project (e.g. `domain-tracker-local`).
2. **APIs & Services → Library** → search **Gmail API** → **Enable**.
3. **Google Auth Platform** (formerly "OAuth consent screen"):
   - **Branding**: app name (anything), your email as support + developer contact.
   - **Audience**: User type **External**, publishing status **Testing**. Under **Test users**, add your own Gmail address.
   - **Data Access** → **Add or remove scopes** → add `https://www.googleapis.com/auth/gmail.metadata` → Save.
4. **Clients** (or **Credentials → Create credentials → OAuth client ID**):
   - Application type: **Chrome Extension**.
   - **Item ID**: paste the extension ID from step 1.4.
   - Create, then copy the **Client ID** (`1234-abc.apps.googleusercontent.com`).
5. Open `manifest.json` and replace `YOUR_CLIENT_ID.apps.googleusercontent.com` with that Client ID.
6. Back in `chrome://extensions`, click the extension's **reload** icon.

Notes:
- On first sync Google shows **"Google hasn't verified this app"**. That's expected for a personal Testing-mode app → **Continue**.
- `gmail.metadata` is a restricted scope, but Testing mode allows it for listed test users with no verification.
- Testing-mode grants expire after ~7 days; Chrome will just ask you to sign in again on the next sync.
- This scope gives access to **headers and labels only**. Gmail physically won't return message bodies with it.

## 2b. Firefox (121+)

The same folder works in Firefox. Firefox uses `background.scripts` (Chrome uses `service_worker`), and since Firefox has no `getAuthToken`, sign-in goes through `identity.launchWebAuthFlow` with a separate **Web application** OAuth client.

**Load it**
1. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `manifest.json` in this folder.
2. Open `about:addons` → Domain Contact Tracker → **Permissions**. Turn on access for `mail.google.com` and `gmail.googleapis.com`. Firefox MV3 treats host permissions as opt-in, and without them the Gmail card and sync won't work.
3. Reload any open Gmail tabs.

**OAuth (Firefox only)**
1. Click the toolbar icon, set or unlock your passphrase, then open **Settings** and copy the **Firefox OAuth redirect URI** (`https://<hash>.extensions.allizom.org/`). It stays the same because the manifest pins the add-on ID `domain-tracker@local.joey`.
2. In the same Google Cloud project: **Clients → Create client → Web application**. Under **Authorized redirect URIs**, paste that URI → Create.
3. Put the new client ID in `manifest.json` → `oauth2.web_client_id`, then click **Reload** in `about:debugging`.
4. Press **Sync new mail**. A Google sign-in window opens. Firefox tokens last about 1 hour; mid-sync expiry is handled by signing in again silently, or with a prompt if that fails.

**Making it permanent**
Temporary add-ons are removed when Firefox restarts, and their stored data may go with them, so **export an encrypted backup** if you rely on it. To keep it installed:
- Sign it privately (free, not published): create an AMO account and API key at <https://addons.mozilla.org/developers/addon/api/key/>, then run
  `npx web-ext sign --channel=unlisted --api-key=$AMO_JWT_ISSUER --api-secret=$AMO_JWT_SECRET` in this folder, and install the resulting `.xpi` by dragging it into Firefox.
- Or use Firefox Developer Edition, Nightly, or ESR with `xpinstall.signatures.required` set to `false` in `about:config`, zip the folder contents, and install via `about:addons` → gear → **Install Add-on From File**.

Firefox shows harmless warnings for Chrome-only keys (`oauth2`, `minimum_chrome_version`, `service_worker`), and Chrome warns about `background.scripts` / `browser_specific_settings`. Both browsers ignore the keys they don't use.

## 3. Use it

1. Click the toolbar icon → create a **master passphrase** (8+ chars, no recovery if lost).
2. Press **Sync new mail**. The first run reads every message's `From / To / Cc / Date` headers (progress shows messages scanned, unique domains, total contacts). Later runs only read mail newer than the last sync.
3. In Gmail, open a thread or type a recipient into To/Cc. If you know other people at that domain, a card appears top-right with **Copy** and (in compose) **Add to Cc**.
4. Visit any website (e.g. `https://acme.com`) → the toolbar badge shows how many contacts you have at that domain. Open the popup for the full list, sortable by most recent, oldest/forgotten, most emails, or name.
5. **Search** by name (`Karen`), address (`karen@`), or domain (`acme.com`). Free-mail addresses are searchable even though they aren't grouped.

The key stays unlocked for the browser session (`chrome.storage.session`, inaccessible to content scripts). Closing Chrome or pressing **Lock** clears it.

## 4. How the data is protected

| Piece | Where | Protection |
|---|---|---|
| Passphrase | never stored | PBKDF2-SHA256, 600,000 iterations, random 16-byte salt |
| Derived keys | `chrome.storage.session` (RAM only, trusted contexts) | cleared on lock / browser exit |
| Domain index keys | IndexedDB primary key | HMAC-SHA256 of `d:<rootDomain>` with a passphrase-derived key |
| Records | IndexedDB | AES-GCM-256, fresh 12-byte IV per write, record ID bound as AAD |
| Settings, sync checkpoint | `chrome.storage.local` | plaintext (free-mail list, toggles, last-synced timestamp only) |

**Why HMAC instead of plain `SHA256(salt + domain)`?** The salt has to sit next to the data, so anyone holding the database could hash a list of popular domains and see which ones you have. Keying the hash with a passphrase-derived key gives the same instant O(1) lookup without that leak.

The PBKDF2 output (512 bits) is split: the first half becomes the AES key, the second half the HMAC key.

## 5. Behaviour details

- **Root domains**: `karen@mail.eu.acme.co.uk` → `acme.co.uk`. A built-in list covers common two-part suffixes (`co.uk`, `com.au`, `co.jp`, …).
- **Free-mail providers** (gmail.com, yahoo.com, outlook.com, hotmail.com, icloud.com, aol.com, proton.me, and a few more) are **not grouped**. Each address there is stored as its own record. Edit the list in **Settings**. Changes apply to newly indexed mail; run **Full rebuild** to regroup old data.
- **Direction**: mail you received indexes the sender. Mail you sent indexes its To/Cc recipients (marked `sent`). Your own address is never stored.
- **Live capture vs API counts**: senders captured from the Gmail page are added with a count of 0 ("seen live in Gmail") so they never double-count against the API sync. The next sync fills in real counts and dates.
- **Interrupted syncs**: progress is saved after every 500-message page. If Chrome or the service worker stops mid-sync, a **Resume** button appears.
- **Add to Cc** opens Gmail's Cc field and types the address. Gmail's DOM isn't a public API, so if a Gmail update breaks this, the button falls back to copying the address.

## 6. Backup & restore

**Settings → Encrypted backup → Export .json** writes the still-encrypted records plus the KDF salt and passphrase verifier. **Import** replaces all local data and locks the extension; unlock with the passphrase that was active when the backup was made. If the popup closes when the file picker opens, use the **⤢** button to open the UI in a full tab and import there.

## 7. Files

```
manifest.json      MV3 config (identity, storage, tabs, activeTab; Gmail host access)
background.js      Service worker: key/session handling, decrypted in-memory index, sync, badges, message router
crypto.js          PBKDF2 → AES-GCM + HMAC keys, encrypt/decrypt JSON, HMAC index hashing
db.js              IndexedDB wrapper (meta + records stores)
domain-utils.js    Header parser, root-domain extraction, free-mail list (shared by all contexts)
gmail-api.js       chrome.identity OAuth, messages.list / messages.get (metadata) with backoff
content-gmail.js   Gmail observer: live capture, thread/compose detection, "other contacts" card
content-gmail.css  Card styling (light + dark)
popup.html/.css/.js  Dark popup: setup/unlock, context card, search, sync, settings, backup
```

## 8. Troubleshooting

- **`OAuth2 request failed: ... bad client id`**: the Client ID in `manifest.json` doesn't match, or the OAuth client's Item ID isn't this extension's ID.
- **`Gmail API 403: access_denied` / not a test user**: add your address under **Audience → Test users**.
- **No card in Gmail**: make sure the extension is unlocked, reload the Gmail tab after installing/reloading the extension, and check that **Show "other contacts" card** is on.
- **Badge empty on a site**: you only get a badge when at least one contact exists for that root domain, and never for free-mail domains.
