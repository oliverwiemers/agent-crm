# Connect Gmail (guide for an agent helping a person)

You are an AI agent. The person wants acrm to send email from their Gmail address. This takes about ten minutes, most of it in Google's web console, which only the person can sign in to. You tell them what to click, and you run the acrm commands.

In every command below, `<name>` is your agent name (the one you used in `INSTALL.md`). Only an agent with the role `admin` can connect an account; the first agent registered is the admin. Run `~/.agent-crm/app/bin/acrm agent whoami --as <name>` and check that `data.role` is `admin`. If it is not, tell the person: an admin agent has to do this. An existing admin agent can promote another one, with the person's words: `~/.agent-crm/app/bin/acrm agent update <agent> --role admin --as <admin-name> --attest-human "<the person's words>"`.

## What the person is agreeing to

Tell the person this before you start, in your own words:

- acrm asks Google for one permission, "Send email on your behalf" (the scope `https://www.googleapis.com/auth/gmail.send`), plus `openid` and `email`, which only tell acrm which address signed in.
- acrm cannot read the mailbox. It cannot see the inbox, the Sent folder or any message. It can only send.
- The sign-in tokens are kept on this machine in `~/.agent-crm/secrets/`, in files only the person's user can read (mode 0600). They are never put in the database, the log or any output.
- Every email still needs the person's approval before it is sent, unless they change that setting later.
- The person can disconnect at any time (the last section).

## Choose how to set up the Google app

Google requires every person who sends through the Gmail API to use an OAuth app. There is no shared one: the person makes their own, once. Google's console has two sensible ways. Ask the person which Google Account owns the mailbox, then choose.

Option A, Personal mode (recommended). Use it when the person will send from their own Google Account and that same account will create the project. Google documents Personal mode as: only the one Google Account that creates the app can authorize it; it needs no app verification, has no user cap, its sign-in does not expire after seven days, and it shows no "unverified app" warning. It is a one-time choice for the project and cannot be changed later. A Google Workspace (company or school) account may still be blocked by its administrator. Follow part A.

Option B, an External app published to production. Use it when Personal mode is not available or the administrator blocks it. The person sees Google's "unverified app" warning once, when they sign in, because Google has not reviewed this app; this guide tells them how to continue. Follow part B.

Never leave an External app in the status "Testing". Google ends the authorization of a Testing app seven days after the person agreed, so the mailbox would silently stop working a week later and need to be connected again. If the person has already made an app in Testing, publish it (part B, step 9).

Official pages these steps follow: [Personal mode and publishing status](https://support.google.com/cloud/answer/15549945), [Personal mode onboarding](https://support.google.com/cloud/answer/15544987), [configure the consent screen](https://developers.google.com/workspace/guides/configure-oauth-consent), [create an OAuth client](https://developers.google.com/workspace/guides/create-credentials), [enable the Gmail API](https://developers.google.com/workspace/guides/enable-apis). Google renames console buttons from time to time. The button and field names below were read from those pages on 2026-12-10 and not clicked through in a live console; if one has moved, look for the closest name or follow the linked page.

## Part A: Personal mode

1. Ask the person to open this page in a browser where they are signed in to the Google Account they want to send from: `https://console.cloud.google.com/auth/overview/personal`

2. Ask them to pick the project. In the drop-down "Personal mode project" they can choose "Create a new project" (it is named `personal-mode-app` unless they type another name). A new project is the simplest choice.

3. Under "Select an Application type" ask them to choose "Desktop app".

4. Leave the checkbox "Use this client for an AI-powered agent" unticked.

5. Ask them to tick the Terms of Service checkbox and click "Continue".

6. A dialog titled "OAuth client created" appears. Ask them to click "Download JSON". Google does not show the client secret again after the dialog is closed. Ask for the full path of the downloaded file (for example `/Users/<them>/Downloads/client_secret_<numbers>.json`). That path is what you give acrm in step 1 of "Connect the mailbox". Do not ask the person to paste the contents of the file into the chat, and do not print it.

7. Ask them to enable the Gmail API for that project: in the console open the Menu, then "APIs & Services", "Library", "Google Workspace", select "Gmail API", and click "Enable". If the button says "Manage", it is already enabled.

8. Nothing more is needed in the console. Google's page for Personal mode does not say that the permission has to be declared in advance, so this guide does not ask for it. The permission is granted on Google's consent screen when the person connects ("Connect the mailbox" below), where they will see "Send email on your behalf". If that screen or the connection fails with a message about the scope, open "Google Auth platform", "Data Access", "Add or Remove Scopes" (the page Google documents for managing scopes), add `https://www.googleapis.com/auth/gmail.send`, save, and connect again.

Go on to "Connect the mailbox".

## Part B: External app, published to production

1. Ask the person to open `https://console.cloud.google.com/` signed in to the Google Account that owns the mailbox, and to create a new project (project picker at the top, "New project", a name such as `acrm`, "Create"), then select it.

2. Enable the Gmail API: Menu, "APIs & Services", "Library", "Google Workspace", select "Gmail API", click "Enable".

3. Open Menu, "Google Auth platform", "Branding". If the page says "Google Auth platform not configured yet", click "Get Started".

4. Under "App Information" ask them to type an "App name" (for example `acrm`) and choose their address as "User support email", then click "Next".

5. Under "Audience" choose "External", then "Next".

6. Under "Contact Information" enter their address in "Email address", then "Next".

7. Under "Finish" tick "I agree to the Google API Services: User Data Policy", then "Continue", then "Create".

8. Open "Data Access", click "Add or Remove Scopes", tick `https://www.googleapis.com/auth/gmail.send` ("Send email on your behalf"), and save.

9. Open "Audience". Under "Publishing status" the app says "Testing". Click "Publish app" and confirm. The status becomes "In production". Do not skip this step: it is what prevents the seven-day expiry. (No test users are needed once the app is in production.)

10. Open "Clients", click "Create Client", choose the application type "Desktop app", type a "Name" (only shown in the console), leave the AI-agent checkbox unticked, and click "Create".

11. In the dialog that follows ask them to click "Download JSON" (if the dialog has no such button, open the new client from the list in "Clients" and look for it there). Ask for the full path of the downloaded file, as in part A step 6.

12. Warn them about the warning screen in advance: because the app is not verified by Google, Google shows a page that says it has not verified the app when they sign in in the next section. That is expected, since they made the app themselves. The page offers a way to continue (it is usually under an "Advanced" link). They should continue. An unverified app is capped by Google at 100 new users in total, which is irrelevant for one person's mailbox.

## Connect the mailbox

1. Ask the person: "May I connect your Gmail now? Google will ask you to sign in and allow sending." You need their actual words for `--attest-human` in the next commands. Then start the sign-in, giving the path of the downloaded JSON:

   ```
   ~/.agent-crm/app/bin/acrm account connect gmail --credentials-file <path-to-downloaded-json> --as <name> --attest-human "<the person's words>"
   ```

   Check: `ok` is `true` and `data.status` is `pending`. `data.authorize_url` is the Google sign-in page. `data.browser_opened` says whether acrm opened it in the person's browser. `data.expires_at` is when the sign-in expires (ten minutes). If `ok` is `false`, read `error.hint`; common causes are in "If something goes wrong".

   A command-line argument is visible to other programs on the machine, which is why the guide uses the file. If the person gives you the client id and secret in the chat instead, put them in a JSON file with your file tool and use `--json -` (this line reads the arguments from the file `connect.json`, which holds `{"client_id": "<id>.apps.googleusercontent.com", "client_secret": "<secret>"}`). Create that file safely: make a private folder with `mktemp -d` (only the person's user can read it), write the file in it with your file tool, run `chmod 600` on the file, and delete the file and the folder as soon as the command has run.


   ```
   ~/.agent-crm/app/bin/acrm account connect gmail --json - --as <name> --attest-human "<the person's words>" < <private-folder>/connect.json
   ```

   `<private-folder>` is the path `mktemp -d` printed. Each shell command of yours may start in another directory, so give the full path (or `cd` into the folder in the same command).

2. If `data.browser_opened` is `false`, show the person `data.authorize_url` and ask them to open it. Tell them what to do on Google's pages: choose the Gmail account to connect; if the "unverified app" warning appears (part B only) continue past it; and on the permission page leave "Send email on your behalf" ticked, then click "Continue" or "Allow". If they untick it, acrm cannot send, and step 3 says so (go back to step 1 and connect again).

3. Finish the connection. This waits up to 50 seconds for the person.

   ```
   ~/.agent-crm/app/bin/acrm account finish gmail --as <name> --attest-human "<the person's words>"
   ```

   Check: `data.status` is `connected`, `data.account.address` is the Gmail address, and `data.account.status` is `connected`. If `data.status` is `pending`, the person has not finished yet: wait, then run the same command again. Repeat until `data.expires_at` from step 1 has passed; after that run step 1 again. Tell the person which address was connected and ask whether it is the one they meant.

4. Check the stored sign-in works, without sending any email:

   ```
   ~/.agent-crm/app/bin/acrm doctor --online
   ```

   Check that the item named `accounts` has `ok` `true`.

5. Show the person the sending rules that apply, and ask whether they want to change them:

   ```
   ~/.agent-crm/app/bin/acrm policy get --as <name>
   ```

   Expect `email.send_mode` `ask` (every email needs approval), `email.daily_cap` `25` and `email.max_recipients` `5`. These are acrm's own limits. Google applies its own sending limits on top; when Google refuses a message, the email's status becomes `failed` and its `error` field says why. To change an acrm limit, ask the person, then run `~/.agent-crm/app/bin/acrm policy set <key> <value> --reason "<why>" --attest-human "<the person's words>" --as <name>`.

## A machine with no browser, or sign-in on another device

Use this when you run on a server, in a container, or the person is at a different computer from the one acrm runs on.

1. Start the sign-in without opening a browser:

   ```
   ~/.agent-crm/app/bin/acrm account connect gmail --credentials-file <path-to-downloaded-json> --no-open --as <name> --attest-human "<the person's words>"
   ```

   Check `data.status` is `pending` and take `data.authorize_url`.

2. Ask the person to open `data.authorize_url` on any device, sign in, and allow sending as above.

3. At the end Google sends their browser to an address that starts with `http://127.0.0.1:`. On a device other than the one running acrm, that page shows an error such as "This site can't be reached". That is expected. Ask the person to copy the full address from the browser's address bar (everything, including the part after `?`) and give it to you. It is single-use and expires within minutes, so ask while the page is open.

4. Write this JSON into a temporary file `finish.json` with your file tool, replacing the text with the address they gave you, and then run the command. Passing it on stdin keeps it out of the process list. The address holds a single-use code, so handle the file like `connect.json`: make a private folder with `mktemp -d` (only the person's user can read it), write the file in it with your file tool, run `chmod 600` on the file, and delete the file and the folder as soon as the command has run.

   ```
   {"redirect_url": "<the address the person copied>"}
   ```

   ```
   ~/.agent-crm/app/bin/acrm account finish gmail --json - --as <name> --attest-human "<the person's words>" < <private-folder>/finish.json
   ```

   As with `connect.json`, `<private-folder>` is the full path `mktemp -d` printed.

   Check `data.status` is `connected` and `data.account.address` is the address they meant. Do not keep the address in notes or memory.

## If something goes wrong

- `no OAuth client was given for gmail`: you left out `--credentials-file`. Use the path of the JSON file from part A step 6 or part B step 11.
- `credentials_file ... cannot be read as JSON` or `holds no "installed" or "web" client`: the file is not the Desktop client download. Check the path; make sure the client's type is "Desktop app".
- `Google did not accept the OAuth client` (code `provider_error`): the client id or secret is wrong, or the client was deleted. Download the JSON again from the "Clients" page and connect again.
- The sign-in finished but the answer says sending was not allowed: the person unticked "Send email on your behalf". Run `account connect` again and have them leave it ticked.
- Google shows `client_user_mismatch` or says the app cannot be used by this account (Personal mode): the person signed in with a different Google Account than the one that created the project. Sign in with the creating account, or use part B in a new project.
- Google shows `redirect_uri_mismatch`: the client's type is not "Desktop app". Create a new client of that type.
- Google shows "Access blocked" or "has not completed the Google verification process" and offers no way to continue: the app is External and still in "Testing" and the person is not a listed test user. Publish it (part B step 9) rather than adding test users, because Testing ends the authorization after seven days.
- `provider_error` where `error.details.status` is `expired` or `denied`: the ten minutes ran out, or the person clicked "Cancel". Run `account connect` again.
- Later, `account list` shows the account with status `needs_reauth`, or an email fails with `not_connected`: Google stopped honouring the stored sign-in. Google ends it when the person removes the app's access, when the app is in Testing for seven days, when it has not been used for six months, when the Google password changes while Gmail permissions are granted, or when a Workspace administrator restricts the app. Run `account connect gmail` again with the same file.
- The first send fails with `provider_error` and a 403 that names `accessNotConfigured` or `SERVICE_DISABLED`: the Gmail API is not enabled for the project that holds the OAuth client. Enable it (part A step 7, or part B step 2) in that project, wait a few minutes, then send again. The connection itself does not need to be redone.
- Anything else: run `~/.agent-crm/app/bin/acrm doctor` and read `fix` on the failing item.

## Disconnect, and revoke at Google

To stop acrm sending from the address, find the account id and disconnect it. acrm deletes the stored sign-in and keeps the account's row, because the log refers to it. The drafts stay.

```
~/.agent-crm/app/bin/acrm account list --as <name>
```

```
~/.agent-crm/app/bin/acrm account disconnect <acct_id> --as <name> --attest-human "<the person's words>"
```

That removes acrm's copy of the sign-in but does not tell Google. To take the permission away at Google as well, the person can open `https://myaccount.google.com/linkedapps` ("View your linked apps" in their Google Account), choose the app they named in step 4 of part B (or `personal-mode-app`), and remove its access. Deleting the OAuth client in the Google console's "Clients" page ends it for good.
