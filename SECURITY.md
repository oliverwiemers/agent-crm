# Security

## Reporting a vulnerability

Please report a vulnerability privately, through a GitHub private security advisory on this repository (the repository's "Advisories" page, then "Report a vulnerability"), or go straight to <https://github.com/oliverwiemers/agent-crm/security/advisories/new>. Do not open a public issue for it. Include what you did, what you expected and what happened, and the output of `acrm version`.

## What the security model is

How much protection acrm gives, and what it cannot give, is written down in [docs/security.md](docs/security.md). That file also lists what counts as a vulnerability here: for example, a way to change data without a log entry, to send an email twice, to send without approval, or to get a secret out of `secrets/` into output.

Anything that needs an attacker who already controls your user account on the machine is outside what acrm can prevent, and is described in that file as well.
