# CareerVault

Personal career-context library + in-browser autofill for application questions.
Right-click any text field on any page → drafts an answer using your library →
optionally saves the final answer back to the library so future drafts get sharper.

## What's in this zip

```
careervault/
├── server/      Local Node server. Reads ~/CareerVault, calls Claude, saves answers.
├── extension/   Chrome extension. Right-click menu + floating draft panel.
└── mac-app/     SwiftUI Mac app. Drag-drop UI for managing the vault.
```

## One-time setup

### 1. Server

```bash
cd server
cp .env.example .env
# open .env in a text editor and paste your real Anthropic API key
open -e .env

npm install
npm start
```

You should see:

```
CareerVault server on http://127.0.0.1:7878
Vault: /Users/braden/CareerVault
```

Leave this terminal running. If you close it, the extension stops working.

### 2. Vault folder

```bash
mkdir -p ~/CareerVault
```

Drop any of these into `~/CareerVault/` (subfolders are fine — the server
walks recursively):

- `.md`, `.markdown`, `.txt` — read as text
- `.pdf` — text extracted via pdfjs
- `.docx` — text extracted via mammoth
- `.rtf` — control words stripped, text kept
- `.html`, `.htm` — tags stripped, text kept

Originals are preserved as-is. The server extracts text on the fly and
caches it until the file's modification date changes.

### 3. Chrome extension

1. Open Chrome → `chrome://extensions`
2. Toggle **Developer mode** on (top right)
3. Click **Load unpacked**
4. Select the `extension/` folder from this project
5. Pin the CareerVault icon to your toolbar (puzzle-piece menu → pin)

Click the icon — it should say "Server: running" and show your file count.
If it says "not running", your `npm start` terminal isn't up.

## Daily use

1. Go to any application page with a text field.
2. **Right-click** in the text field → **Draft with CareerVault**.
3. A panel appears on the right with the detected question.
4. Edit the question if detection grabbed the wrong text, then click **Draft answer**.
5. Edit the draft to taste.
6. **Insert into page** drops the answer into the field you right-clicked.
7. **Save to library** writes the question + final answer to `~/CareerVault/answers/`
   so future drafts can reuse this answer.

## Endpoints (for debugging / curl)

```bash
# What's in the vault?
curl http://127.0.0.1:7878/health

# Generate a draft
curl -X POST http://127.0.0.1:7878/draft \
  -H 'content-type: application/json' \
  -d '{"question":"..."}'

# Save an answer
curl -X POST http://127.0.0.1:7878/save-answer \
  -H 'content-type: application/json' \
  -d '{"question":"...","answer":"...","source":"https://..."}'
```

## Mac app (optional but nice)

The `mac-app/` folder contains a SwiftUI app for managing your vault.
You can also just use Finder — the app and the extension both read the
same `~/CareerVault/` folder, so they stay in sync automatically.

### Build and run

1. Open `mac-app/CareerVault.xcodeproj` in Xcode
2. Cmd+R to build and run, or Product → Archive to ship a real `.app`

### What it does

- Lists every file in `~/CareerVault/` (recurses into subfolders)
- Click a file → markdown preview on the right
- Drag any file from Finder onto the sidebar → copies into the vault
- Right-click → Reveal in Finder / Move to Trash
- Status bar shows whether the server is running and how many files it sees
- Auto-refreshes when files change from outside the app (e.g. extension saves answers)

## Roadmap (decided, not built)

- **M4** Structured intake: prompt user for stories when vault lacks context
- **M5** Embedding-based retrieval (only when vault > ~100 files)
- **M6** iCloud / git sync for the vault folder

## Out of scope (don't build)

- Resume builder
- Auto-submit
- Hosted / multi-tenant version
- Mobile app
- Library sharing
