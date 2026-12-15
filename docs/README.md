# The documents of agent-crm

This page lists every document in the repository and says what it is for. Pick the group that fits you.

## For the owner

The owner is the person whose CRM it is.

- [README.md](../README.md): what agent-crm is, how to install it, and whether you can trust it.
- [Gmail guide](email-gmail.md): connecting a Gmail address so your agent can send email. Your agent follows it with you.
- [Outlook guide](email-outlook.md): the same for an Outlook address, personal or work.
- [The first real send](first-live-send.md): a checklist for the first real email through Gmail or Outlook. It has not been ticked yet.
- [Roadmap](roadmap.md): what is planned next, what other CRMs have that acrm lacks, and what is deliberately left out.
- [Security model](security.md): what acrm protects and what it cannot stop. The parts people look for most:
  - "The audit log": what is recorded, and how to check that nobody changed it.
  - "The anchor file": a file where acrm keeps copies of the log's latest fingerprint.
  - "Publishing the anchor": one script that puts those copies in a git repository and one that checks them.
  - "Backup and restore": how to make a copy of the database and how to bring it back.
  - "The permission rules to set in your agent": the rules that make your agent ask you before it sends email or changes what acrm may do.
  - "What acrm cannot stop": the limits, stated plainly.

## For the agent

- [INSTALL.md](../INSTALL.md): the steps an agent follows to install and set up acrm.
- [skill/SKILL.md](../skill/SKILL.md): the template of the skill file. Setup fills in the agent's name and the path of `acrm`, then writes it where the agent's harness keeps skills, or hands the text to the agent to keep.
- The agent can also ask acrm itself. `acrm help` lists the commands, and `acrm help person upsert` describes one.

## For contributors

- [CONTRIBUTING.md](../CONTRIBUTING.md): how to set up, run the tests and what a change must follow.
- [SECURITY.md](../SECURITY.md): how to report a vulnerability.
- [The design](superpowers/specs/2026-12-09-agent-crm-design.md): what acrm is meant to be and why. It is kept current; section 10 lists the invariants that CONTRIBUTING.md points to.
- [The owner's brief for cadence and integrity](superpowers/specs/2026-12-11-cadence-integrity-brief.md): what the owner asked for in the second round of work. It is kept word for word.
- [The first build plan](superpowers/plans/2026-12-09-agent-crm.md): how the first version was built. A record; where it differs from the design or the code, those are right.
- [The cadence and integrity plan](superpowers/plans/2026-12-11-cadence-integrity.md): how the second round was built, with the decisions made along the way. A record.

This repository has no wiki. The documents live here next to the code, and `test/docs.test.ts` checks every command they show against the program.
