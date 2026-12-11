# The first real send: a checklist for the owner

The automated tests of agent-crm use fake Gmail and Outlook providers. The people who built this have not sent a real message through Gmail or through Outlook. Nothing on this page has been ticked yet. It is finished only when you have ticked every step with a real message that arrived, once for Gmail and once for Outlook, whichever of the two you use.

Use an address you control as the recipient, and your own mailbox as the sender. Do this with an agent that can run shell commands, or run the commands yourself. `<name>` is the agent's name and must be an admin for the connection steps.

## Gmail

1. Create the Google app. Follow [the Gmail guide](email-gmail.md), part A (Personal mode) or part B. Look for: the downloaded client JSON file, and the Gmail API shown as enabled in the project. Do not leave an External app in "Testing".

2. Connect and finish, as the guide's "Connect the mailbox" says. The two commands are:

   ```
   ~/.agent-crm/app/bin/acrm account connect gmail --credentials-file <path-to-downloaded-json> --as <name> --attest-human "<your words>"
   ~/.agent-crm/app/bin/acrm account finish gmail --as <name> --attest-human "<your words>"
   ```

   Look for: `data.status` is `pending` after the first, and `connected` after the second.

3. Check the sign-in online:

   ```
   ~/.agent-crm/app/bin/acrm doctor --online
   ```

   Look for: the email account check passes. If it fails, read its `fix` line before going on.

4. Draft a message to an address you control:

   ```
   ~/.agent-crm/app/bin/acrm email draft --to <your-other-address> --subject "acrm first send" --body-text "Test of the first real send." --as <name>
   ```

   Look for: `data.id` (an `eml_` id) and `data.status` `draft`.

5. Ask to send. In the default `ask` mode this does not send:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --reason "first real send" --as <name>
   ```

   Look for: an error with the code `approval_required`, the preview (from, to, subject, text) in `error.details.preview`, and the code in `error.details.approval_code`. Read the preview yourself. If it is not what you meant, stop.

6. Approve it, with the code and your own words:

   ```
   ~/.agent-crm/app/bin/acrm email send <eml_id> --approval-code <code> --attest-human "<your words>" --reason "first real send" --as <name>
   ```

   Look for: `ok` is `true` and `data.status` is `sent`.

7. Check with your own eyes, not with acrm. Open Gmail and look in the Sent folder of the sending address, then in the inbox of the receiving address. Tick this step only when the message is in both.

8. If the result of step 6 was `unknown` (the connection dropped, so acrm does not know), do not send again. Look in the Sent folder. Then tell acrm what you found, as `sent` if it is there or `failed` if it is not:

   ```
   ~/.agent-crm/app/bin/acrm email resolve <eml_id> --outcome <sent-or-failed> --reason "checked the Sent folder" --attest-human "<your words>" --as <name>
   ```

   Look for: `data.status` matches what you found. `email get <eml_id>` shows the same.

## Outlook

1. Create the Microsoft app. Follow [the Outlook guide](email-outlook.md). Look for: the application (client) id, the tenant value, and "Allow public client flows" set to "Yes".

2. Connect and finish. The sign-in is by a code you type on Microsoft's page:

   ```
   ~/.agent-crm/app/bin/acrm account connect outlook --client-id <application-client-id> --tenant <tenant-value> --as <name> --attest-human "<your words>"
   ~/.agent-crm/app/bin/acrm account finish outlook --as <name> --attest-human "<your words>"
   ```

   Look for: `data.user_code` and `data.authorize_url` after the first; `data.status` `connected` after the second.

3. Steps 3 to 8 are the same as for Gmail above, with the Outlook address as the sender. In step 7 look in the Sent Items folder of Outlook, then in the inbox of the receiving address.

## What most often goes wrong the first time

- Gmail: the Gmail API is not enabled in the project. The send fails and the email's `error` says so. Enable it in the console (guide, part A step 7) and send again with `email send`.
- Gmail: the app was left in "Testing". It works, then stops about a week later and needs connecting again. Publish it (guide, part B step 9).
- Outlook: "Allow public client flows" is off. Microsoft refuses the sign-in at step 2. Switch it on in the app's Authentication page and connect again.
- Either: the sign-in expired before you finished it. Run the connect command again.

## When it is done

Tick each step above with the real message, then say so in the README's "Known limitation" section. Until then that section stays as it is.
