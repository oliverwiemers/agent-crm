# Connect Outlook (guide for an agent helping a person)

You are an AI agent. The person wants acrm to send email from their Outlook address: a personal address (outlook.com, hotmail.com, live.com) or a work or school address (Microsoft 365). This takes about fifteen minutes, most of it in Microsoft's web console, which only the person can sign in to. You tell them what to click, and you run the acrm commands.

In every command below, `<name>` is your agent name (the one you used in `INSTALL.md`). Only an agent with the role `admin` can connect an account; the first agent registered is the admin. Run `~/.agent-crm/app/bin/acrm agent whoami --as <name>` and check that `data.role` is `admin`. If it is not, tell the person: an admin agent has to do this. An existing admin agent can promote another one, with the person's words: `~/.agent-crm/app/bin/acrm agent update <agent> --role admin --as <admin-name> --attest-human "<the person's words>"`.

## Read this first: Microsoft needs a tenant, even for a personal mailbox

Microsoft makes every app that signs people in register in the Microsoft Entra admin center, and registering needs a Microsoft Entra tenant (a directory). Microsoft's own instructions list "an Azure account that has an active subscription" and "a workforce or external tenant" (the "Default Directory" is enough) as what is needed first. A personal Microsoft account on its own has no tenant. Microsoft's pages say that a free Azure account is the way to get one; Microsoft does not state anywhere that registering works without one, so do not try to skip this.

Ask the person which case they are in:

- They already have a work or school Microsoft account that may register apps (an IT administrator may have to do the steps, or allow it). Use that account for the console steps. Skip step 1.
- They have only a personal Microsoft account. They must sign up for a free Azure account first (step 1). It creates a Default Directory, and they become its administrator. The app they register there can still send from their personal mailbox.

Official pages these steps follow: [register an app in Microsoft Entra ID](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [configure a desktop app (public client flows)](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-registration), [the device code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code), [accepted account types and tenant values](https://learn.microsoft.com/en-us/entra/identity-platform/supported-accounts-validation), [create a tenant](https://learn.microsoft.com/en-us/entra/fundamentals/create-new-tenant). Microsoft renames console items from time to time. The names below ("App registrations", "New registration", "Supported account types", "Authentication", "Advanced settings", "Allow public client flows") were read from those pages on 2026-12-10 and not clicked through in a live console; if one has moved, look for the closest name or follow the linked page.

## What the person is agreeing to

Tell the person this before you start, in your own words:

- acrm asks Microsoft for these permissions (scopes): `offline_access` (to stay signed in without asking again), `Mail.Send` (to send mail as them) and `User.Read` (to learn which address signed in).
- acrm cannot read the mailbox. It does not ask for any permission to read mail. It can only send.
- The sign-in tokens are kept on this machine in `~/.agent-crm/secrets/`, in files only the person's user can read (mode 0600). They are never put in the database, the log or any output.
- Every email still needs the person's approval before it is sent, unless they change that setting later.
- The person can disconnect at any time (the last section).

## Register the app

1. Only if the person has no tenant: ask them to sign up for a free Azure account at `https://azure.microsoft.com/pricing/purchase-options/azure-account`, using their Microsoft account, and to finish the sign-up. Then continue with step 2, signed in with the same account. Warn them first: Microsoft's sign-up asks for a phone number and a credit or debit card (not prepaid) to verify their identity. Microsoft's page says the card is not charged at sign-up ([Azure free account FAQ](https://azure.microsoft.com/pricing/purchase-options/azure-account), read on 2026-12-10).

2. Ask the person to open `https://entra.microsoft.com` and sign in as the administrator of their tenant (the account from step 1, or their work account). If they can reach several tenants, they choose the one to use with the "Settings" icon in the top menu.

3. Ask them to browse to "Entra ID", then "App registrations", and click "New registration".

4. In "Name" they type a name for the app, for example `acrm`.

5. Under "Supported account types" they choose one entry, depending on whose mailbox it is:

   - Any mailbox, personal or work (recommended; also right when unsure): "Any Entra ID Tenant + Personal Microsoft accounts". The `--tenant` value is `common`.
   - Only personal addresses (outlook.com, hotmail.com, live.com): "Personal accounts only". The `--tenant` value is `consumers`.
   - Only work or school addresses of any organization: "Multiple Entra ID tenants". The `--tenant` value is `organizations`.
   - Only addresses in their own organization: "Single tenant only". The `--tenant` value is the tenant's "Directory (tenant) ID", shown on the app's "Overview" page.

   Leave "Redirect URI" empty. Write down the `--tenant` value that goes with the choice.

6. They click "Register". The app's "Overview" page opens. Ask them to copy the "Application (client) ID" (a value like `00001111-aaaa-2222-bbbb-3333cccc4444`) and give it to you. It is not a secret.

7. They open "Authentication" under "Manage". Under "Advanced settings" they set "Allow public client flows" to "Yes" and click "Save". Without this, Microsoft refuses the sign-in (see "If something goes wrong"). Do not create a client secret: acrm uses none for Outlook.

Nothing else needs to be configured in the console: the permissions are requested and agreed to when the person signs in. (A work or school tenant can forbid users from agreeing to permissions. If so, Microsoft says an administrator must approve; see "If something goes wrong".)

## Connect the mailbox

1. Ask the person: "May I connect your Outlook now? Microsoft will show you a code to type in and ask you to sign in and allow sending." You need their actual words for `--attest-human` in the next commands. Then start the sign-in with the client id and tenant value from above. Leave `--tenant` out for `common`.

   ```
   ~/.agent-crm/app/bin/acrm account connect outlook --client-id <application-client-id> --tenant <tenant-value> --as <name> --attest-human "<the person's words>"
   ```

   Check: `ok` is `true` and `data.status` is `pending`. `data.authorize_url` is the Microsoft page where the code is typed, `data.user_code` is the code, `data.browser_opened` says whether acrm opened the page, and `data.expires_at` is when the code expires (about fifteen minutes). If `ok` is `false`, read `error.hint`; the common causes are in "If something goes wrong".

2. Show the person `data.authorize_url` (if `data.browser_opened` is `false` or they are on another device) and `data.user_code`. Tell them: open that page, type the code, sign in with the mailbox to connect, and click "Accept" for the permissions. This works on any device with a browser, such as their phone, so it also works when acrm runs on a machine without a browser.

3. Finish the connection. This waits up to 50 seconds and checks Microsoft every few seconds.

   ```
   ~/.agent-crm/app/bin/acrm account finish outlook --as <name> --attest-human "<the person's words>"
   ```

   Check: `data.status` is `connected`, `data.account.address` is the mailbox address, and `data.account.status` is `connected`. If `data.status` is `pending`, the person has not finished yet: wait a moment, then run the same command again. Repeat until `data.expires_at` has passed; after that run step 1 again. Tell the person which address was connected and ask whether it is the one they meant.

4. Check the stored sign-in works, without sending any email:

   ```
   ~/.agent-crm/app/bin/acrm doctor --online
   ```

   Check that the item named `accounts` has `ok` `true`.

5. Show the person the sending rules that apply, and ask whether they want to change them:

   ```
   ~/.agent-crm/app/bin/acrm policy get --as <name>
   ```

   Expect `email.send_mode` `ask` (every email needs approval), `email.daily_cap` `25` and `email.max_recipients` `5`. These are acrm's own limits. Microsoft applies its own sending and throttling limits on top; when Microsoft refuses a message, the email's status becomes `failed` and its `error` field says why. To change an acrm limit, ask the person, then run `~/.agent-crm/app/bin/acrm policy set <key> <value> --reason "<why>" --attest-human "<the person's words>" --as <name>`.

## A machine with no browser

Nothing special is needed. The device code flow does not use a browser on the machine acrm runs on: add `--no-open` to step 1 of "Connect the mailbox" so that acrm does not try to open one, give the person `data.authorize_url` and `data.user_code`, and let them use any device.

```
~/.agent-crm/app/bin/acrm account connect outlook --client-id <application-client-id> --tenant <tenant-value> --no-open --as <name> --attest-human "<the person's words>"
```

If the client id is passed on stdin instead (it is not secret, but this keeps the line short), write `{"client_id": "<application-client-id>", "tenant": "<tenant-value>"}` into `connect.json` in a private folder (`mktemp -d`) with your file tool, and delete it afterwards. Then run `~/.agent-crm/app/bin/acrm account connect outlook --json - --as <name> --attest-human "<the person's words>" < connect.json`.

## If something goes wrong

- `no OAuth client was given for outlook`: you left out `--client-id`. Pass the "Application (client) ID" from step 6 of "Register the app".
- `Outlook sign-in uses no client secret`: you passed `--client-secret`. Leave it out.
- Microsoft answers with `AADSTS7000218` ("The request body must contain the following parameter: 'client_assertion' or 'client_secret'"): "Allow public client flows" is not set to "Yes". Do step 7 of "Register the app", then run `account connect` again.
- `AADSTS700016` ("The application wasn't found in the directory/tenant"): the `--tenant` value does not match the app's account type, or the client id is wrong. Check both against steps 5 and 6.
- `AADSTS50020` (the account does not exist in the tenant): the app is "Single tenant only" or work-only and the person signed in with an account from another directory. Register again with "Any Entra ID Tenant + Personal Microsoft accounts" and `--tenant common`.
- `AADSTS65001` or a page that says an administrator must approve: the organization does not let users agree to permissions themselves. The person's administrator has to approve the app for `Mail.Send` and `User.Read`, or the person can use a personal mailbox instead.
- `provider_error` where `error.details.status` is `authorization_declined`, `expired_token` or `bad_verification_code`: the person clicked "Cancel", the fifteen minutes ran out, or the code was mistyped. Run `account connect` again, and give them the new code.
- `provider_error` where `error.details.status` is `send_not_granted`: the person signed in but did not accept the permission to send mail. Run `account connect` again and ask them to accept every permission on Microsoft's page.
- Later, `account list` shows the account with status `needs_reauth`, or an email fails with `not_connected`: Microsoft stopped honouring the stored sign-in. That happens when the sign-in is not used for 90 days, when the person's password was changed, or when an administrator revoked it. Run `account connect outlook` again with the same client id and tenant.
- The first send fails with `provider_error` naming `MailboxNotEnabledForRESTAPI`: the Microsoft account that signed in has no Outlook mailbox that Microsoft Graph can reach (for example a work account with no Exchange Online licence). Connect an account that has a mailbox: run `account connect outlook` again and have the person sign in with it.
- Anything else: run `~/.agent-crm/app/bin/acrm doctor` and read `fix` on the failing item.

## Disconnect, and revoke at Microsoft

To stop acrm sending from the address, find the account id and disconnect it. acrm deletes the stored sign-in and keeps the account's row, because the log refers to it. The drafts stay.

```
~/.agent-crm/app/bin/acrm account list --as <name>
```

```
~/.agent-crm/app/bin/acrm account disconnect <acct_id> --as <name> --attest-human "<the person's words>"
```

That removes acrm's copy of the sign-in but does not tell Microsoft. To take the permission away there as well, the person can remove the app's access in their Microsoft account: look in the account's privacy settings for the list of apps and services that can access its data (for a work or school account, in the "My Apps" portal), find the app by the name chosen in step 4 of "Register the app", and remove its access. Microsoft moves these pages around and this guide could not confirm their current address on an official Microsoft page, so use the one your account shows. Deleting the app registration in the Entra admin center ends it for good.
