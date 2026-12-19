# Backlog

Ideas not built yet.

## 1. "Sign-in page port" setting (`MACONOMY_SIGNIN_PORT`)

The sign-in page listens on 127.0.0.1 on a random port. A user got `ERR_CONNECTION_TIMED_OUT` on
it; the cause is not known. A timeout rather than a refusal suggests security software dropping
the connection. A fixed port is something IT can allow; it doesn't help when the rule is on the
program, or the browser may not open local addresses.

- Optional extension setting and env var; blank: a random port, as now.
- Port taken: fail with a clear message. No silent fallback to a random port, which would bring
  the timeout back.
- To diagnose, while the page waits (10 minutes): `Test-NetConnection 127.0.0.1 -Port <port>` and
  `netstat -ano | findstr <port>`.
- Workaround today: URL, shortname, user name and password all in the settings, so no page is
  needed.

## 2. Saving passwords in the browser

Let the browser's own password manager save and fill the passwords, so that switching systems
doesn't mean retyping them. Prototype first, in Chrome and Edge: it is not known whether they save
and fill the right entry when the user switches systems.

- Needs item 1: browsers save per address, port included.
- All systems share that address, and browsers tell logins apart by user name only. So give the
  browser a combined name, e.g. `Administrator @ acmed01 (acme-d01.example.com)`.
- The password input becomes a real `type=password`; today it is a masked text input, so that
  browsers don't offer to save it (see the top of `src/signIn.ts`).
- Accepted risks: browser sync may copy client passwords to the user's Google or Microsoft
  account; another local program could take the fixed port and imitate the page.
- If it proves unreliable: a `SecretStore` on the operating system's credential store (Windows
  through PowerShell, macOS through `security`). The page already supports one, with a "Remember
  the password on this computer" box.

## 3. A default files folder (`~/.maconomymcp/files`)

Downloads, long results and imports would work straight after install, in a new folder that holds
only what Claude saved or the user put there.

- Pre-fill the extension's "Files folder" setting: `"default": "${HOME}/.maconomymcp/files"` in
  `manifest.json` (`C:\Users\<you>\.maconomymcp\files` on Windows). Cleared: files off, as now.
  Other clients: off unless `MACONOMY_FILES_DIR` is set, as now.
- The server also expands a leading `~` or an unreplaced `${HOME}` in path settings; today it would
  create a folder with that name.
- Create the folder at startup, so that there is a place to put files to import; today it is
  created at the first save.
- README: files are no longer "only in a folder you choose"; install step 3; results too long for
  one answer stay in the folder, data of several clients together, and nothing deletes them.
- To check with a real install: whether Claude Desktop fills in `${HOME}`, whether clearing the
  field switches files off, and what people updating from 1.2.0 get.
- Known drawback: macOS hides folders that start with a dot.
