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

## 3. `~` in folder and file settings

Expand a leading `~` in `MACONOMY_FILES_DIR`, `MACONOMY_AUDIT_DIR` and
`MACONOMY_INSTRUCTIONS_FILE`, for people who write them in a client's configuration. Today the
server takes it literally and would use a folder named `~`.

# Decided against

- **A default files folder** (`~/.maconomymcp/files`): nobody would look there, so client data
  would pile up unseen. Users choose the folder, and files stay off until they do. Downloads is a
  good choice, as people see it and clean it up; it is not pre-filled, because that would open
  everyone's Downloads to Claude without asking.
- **A tool that lists the files folder**: with Downloads it would show Claude all the file names
  there. The user gives the name instead.
