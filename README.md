# Already Built

Finds the features you have already built in your GitHub repositories. Each person signs in with Coditas, brings their own GitHub token and their own AI, and sees only their own repositories. The AI is either their Claude plan or an API key for Claude, OpenAI or Gemini, so there is no shared bill.

**Using the app?** Open its address and log in with Coditas. You do not need anything below, or any Potato details.

## Run your own copy (developers only)
The app has one Potato client ID and secret, shared by everyone who uses it. They are set once on each computer or server that runs the app. They are not in this repository, because anyone who can read it could then pose as the app.

1. Install Node 22 or newer. There are no packages to install.
2. `cp .env.example .env` and add the app's Potato client ID and secret. Ask the app's owner for them.
3. Once per app: on potato.coditas.org, open its Overview page and add the callback URL `http://localhost:3000/callback`.
4. `npm start`, then open http://localhost:3000

`npm test` runs the real server against stand-ins for Potato, GitHub and the AI services. It needs no accounts or keys.

## Host it on Coditas Lab
`lab.yml` has everything the lab needs. The address is `https://already-built.coditas.net`.

1. On Potato, add the callback URL `https://already-built.coditas.net/callback`.
2. On https://lab.coditas.net choose **New app** and pick this repository.
3. Set `POTATO_CLIENT_ID`, `POTATO_CLIENT_SECRET` and `ENCRYPTION_KEY` (output of `openssl rand -base64 48`). Keep a copy of the key.

Each push to the branch you picked deploys again. Push when nobody is having repositories read: a restart signs everyone out and interrupts reading.

## Host it somewhere else
You need one server with a disk that is kept between restarts, behind something that provides https.

1. Add `https://<your address>/callback` on Potato.
2. Set these where the server runs. Do not put them in git.

   | Setting | Value |
   |---|---|
   | `BASE_URL` | `https://<your address>` |
   | `POTATO_CLIENT_ID`, `POTATO_CLIENT_SECRET` | From the app's Potato page |
   | `ENCRYPTION_KEY` | Output of `openssl rand -base64 48`. Keep a copy somewhere safe: if it is lost or changed, everyone reconnects |
   | `TRUST_PROXY` | `1` if a proxy or load balancer sits in front. It must add the visitor's address to `X-Forwarded-For` |

3. Start it:

   ```bash
   docker build -t already-built .
   docker run -d --name already-built --restart unless-stopped -p 127.0.0.1:3000:3000 -v already-built-data:/data --env-file .env already-built
   ```

- The server will not start on a public address without https, an encryption key and the Potato values.
- **Run one copy only.** Two copies sharing the disk would overwrite each other's data.
- `GET /healthz` answers when the server is up.
- Back up `/data`, and keep the backup apart from `ENCRYPTION_KEY`.
- Do not let people reach port 3000 directly, only through https.

## What each person does
1. Signs in with Coditas.
2. Creates a read-only GitHub token from a prefilled link and pastes it. A token covers one owner (a person or an organisation).
3. Ticks the repositories to allow. Nothing else is read.
4. Connects an AI:
   - **Claude plan:** copies one command into a terminal. Their own Claude Code reads the repositories. Needs Claude Code, signed in.
   - **API key:** pastes a key for Claude, OpenAI or Gemini. The server does the reading.

## How it works
| File | Job |
|---|---|
| `server.js` | Sign-in, GitHub, the API, and reading with an API key |
| `plan.js` | The tools a person's own Claude Code uses, at `/mcp`, and instant answers |
| `ai.js` | The only file that calls an AI service |
| `prompts.js` | Every instruction an AI receives |
| `store.js` | Saving and encryption |
| `public/` | The page |

With a Claude plan, questions are answered straight away by matching the features and search words Claude saved, without an AI. The person can then ask Claude Code to check an answer against the code. With an API key, the AI answers each question.

## Security
- GitHub tokens and AI keys are encrypted (AES-256-GCM) and never sent back to the browser. Claude plan commands are stored only as a fingerprint.
- Claude login tokens, such as `sk-ant-oat01-` from `claude setup-token`, are refused, because Anthropic does not allow other apps to use them.
- A plan command works for 90 days, and pauses if its owner has not signed in for 30. Tokens and keys are deleted after 90 days without signing in. Anyone can delete all their data in Setup.
- The plan command turns off Claude Code's file, terminal and web tools, so text hidden in a repository cannot use them. Do not run it with permission checks turned off.
- Known secret formats are removed from code before an AI or the page sees it, and credential files are skipped. This works on patterns and **can miss things**, so do not select repositories that hold live secrets.
- Selected code goes to the AI company each person chose. Google can use code sent with a free Gemini key to improve its products, so do not use one for client code.
- Sign-ins and API calls are limited per minute.
- `data/audit.log` records who did what, without tokens or code.

## Good to know
- Large repositories are sampled, not read in full. The app shows how many files were read.
- Nothing is read again automatically, because it uses that person's plan or credit.
- Restarting signs everyone out. API-key chats are not kept.
