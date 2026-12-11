# The first real send: a checklist for the owner

The automated tests of agent-crm use fake Gmail and Outlook providers. The people who built this have not sent a real message through Gmail or through Outlook. Nothing on this page has been ticked yet. It is finished only when you have ticked every step with a real message that arrived, for each provider you use: do the Gmail part, the Outlook part, or both.

Use an address you control as the recipient, and your own mailbox as the sender. Do this with an agent that can run shell commands, or run the commands yourself. `<name>` is the agent's name and must be an admin for the connection steps.

## Gmail

1. Create the Gmail app. Follow [the Gmail guide](email-gmail.md), part A (Personal mode) or part B. Look for: the downloaded client JSON file, and the Gmail API shown as enabled in the project (part A step 7, part B step 2). Do not leave an External app in "Testing".

2. Connect. Run the first command, then sign in on Google's page, then run the second. The guide's "Connect the mailbox" has the details.

   ```
   ~/.agent-crm/app/bin/acrm account connect gmail --credentials-file <path-to-downloaded-json> --as <name> --attest-human "<your words>"
   ~/.agent-crm/app/bin/acrm account finish gmail --as <name> --attest-human "<your words>"
   ```

   Look for: after the first command, `data.status` is `pending` and `data.authorize_url` is Google's sign-in page (acrm opens it in your browser unless `data.browser_opened` is `false`, in which case open the address yourself). Choose the mailbox, leave "Send email on your behalf" ticked, and allow it. Only then run the second command; `data.status` is `connected` after it.

3. Check the sign-in online:

   ```
   ~/.agent-crm/app/bin/acrm doctor --online
   ```

   Look for: the check named `accounts` passes and lists the Gmail address. If it fails, read its `fix` line before going on.

4. Find the id of the Gmail account. If you connected both providers, the first one connected is the default, so name the account you mean:

   ```
   ~/.agent-crm/app/bin/acrm account list --as <name>
   ```

   Look for: the item whose `provider` is `gmail` and whose `address` is the mailbox you connected. Note its `id` (it starts with `acct_`).

5. Draft a message to an address you control, from that account:

   ```
   ~/.agent-crm/app/bin/acrm email draft --account-id <acct_id> --to <your-other-address> --subject "acrm first send" --body-text "Test of the first real send." --as <name>
   ```

   Look for: `data.id` (an `eml_` id) and `data.status` `draft`.

6. Ask to send. In the default `ask` mode this does not send:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --reason "first real send" --as <name>
   ```

   Look for: an error with the code `approval_required`, the preview in `error.details.preview`, and the code in `error.details.approval_code`. Read the preview yourself. `details.preview.from` must be the Gmail address. If it is another address, or the text is not what you meant, stop: draft again with the right `--account-id`.

7. Approve it, with the code and your own words:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --approval-code <code> --attest-human "<your words>" --reason "first real send" --as <name>
   ```

   Look for: `ok` is `true` and `data.status` is `sent`.

8. Check with your own eyes, not with acrm. Open Gmail and look in the Sent folder of the sending address. Tick this part only when the message is in that Sent folder and has arrived in the inbox of the address you control.

9. If the result of step 7 was `unknown` (the connection dropped, so acrm does not know), do not send again. Look in the Sent folder. Then tell acrm what you found, `sent` if it is there or `failed` if it is not:

   ```
   ~/.agent-crm/app/bin/acrm email resolve <eml_id> --outcome <sent-or-failed> --reason "checked the Sent folder" --attest-human "<your words>" --as <name>
   ```

   Look for: `data.status` matches what you found. `email get <eml_id>` shows the same.

## Outlook

1. Create the Outlook app. Follow [the Outlook guide](email-outlook.md). Look for: the application (client) id, the tenant value, and "Allow public client flows" set to "Yes".

2. Connect. The sign-in is by a code you type on Microsoft's page. Run the first command, sign in on Microsoft's page, then run the second.

   ```
   ~/.agent-crm/app/bin/acrm account connect outlook --client-id <application-client-id> --tenant <tenant-value> --as <name> --attest-human "<your words>"
   ~/.agent-crm/app/bin/acrm account finish outlook --as <name> --attest-human "<your words>"
   ```

   Look for: after the first command, `data.user_code` and `data.authorize_url`. Open the address, type the code, sign in with the mailbox and accept the permissions. Only then run the second command; `data.status` is `connected` after it.

3. Check the sign-in online:

   ```
   ~/.agent-crm/app/bin/acrm doctor --online
   ```

   Look for: the check named `accounts` passes and lists the Outlook address. If it fails, read its `fix` line before going on.

4. Find the id of the Outlook account. If you connected both providers, the first one connected is the default, so name the account you mean:

   ```
   ~/.agent-crm/app/bin/acrm account list --as <name>
   ```

   Look for: the item whose `provider` is `outlook` and whose `address` is the mailbox you connected. Note its `id` (it starts with `acct_`).

5. Draft a message to an address you control, from that account:

   ```
   ~/.agent-crm/app/bin/acrm email draft --account-id <acct_id> --to <your-other-address> --subject "acrm first send" --body-text "Test of the first real send." --as <name>
   ```

   Look for: `data.id` (an `eml_` id) and `data.status` `draft`.

6. Ask to send. In the default `ask` mode this does not send:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --reason "first real send" --as <name>
   ```

   Look for: an error with the code `approval_required`, the preview in `error.details.preview`, and the code in `error.details.approval_code`. Read the preview yourself. `details.preview.from` must be the Outlook address. If it is another address, or the text is not what you meant, stop: draft again with the right `--account-id`.

7. Approve it, with the code and your own words:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --approval-code <code> --attest-human "<your words>" --reason "first real send" --as <name>
   ```

   Look for: `ok` is `true` and `data.status` is `sent`.

8. Check with your own eyes, not with acrm. Open Outlook and look in the Sent Items folder of the sending address. Tick this part only when the message is in that Sent folder and has arrived in the inbox of the address you control.

9. If the result of step 7 was `unknown` (the connection dropped, so acrm does not know), do not send again. Look in the Sent folder. Then tell acrm what you found, `sent` if it is there or `failed` if it is not:

   ```
   ~/.agent-crm/app/bin/acrm email resolve <eml_id> --outcome <sent-or-failed> --reason "checked the Sent folder" --attest-human "<your words>" --as <name>
   ```

   Look for: `data.status` matches what you found. `email get <eml_id>` shows the same.

## What most often goes wrong the first time

- Gmail: the Gmail API is not enabled in the project. The send fails and the email's `error` says so. Enable it in the console (guide, part A step 7) and send again with `email send`.
- Gmail: the app was left in "Testing". It works, then stops about a week later and needs connecting again. Publish it (guide, part B step 9).
- Outlook: "Allow public client flows" is off. Microsoft refuses the sign-in at step 2. Switch it on in the app's Authentication page and connect again.
- Either: the sign-in expired before you finished it. Run the connect command again.

## When it is done

Tick each step above with the real message, then say so in the README's "Known limitation" section. Until then that section stays as it is.
