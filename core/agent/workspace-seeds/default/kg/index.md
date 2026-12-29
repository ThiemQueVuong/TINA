---
okf_version: "0.3"
title: Personal Knowledge Graph
description: Durable people, companies, meetings, decisions, and tasks maintained by your TINA knowledge agent.
---

# Knowledge graph

This directory is an [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format) v0.3 bundle: the agent's durable knowledge as markdown files with YAML frontmatter.

- [entities](entities/index.md) — typed entities (`kg/entities/<type>/<slug>.md`). Ships with a small
  worked EXAMPLE (a person, a company, and a meeting, cross-linked with `[[wikilinks]]`) so the shape is
  clear; grows as the agent records real knowledge. Delete the examples once you have your own.
