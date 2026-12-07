---
schema: 1
id: bill-split
title: Splitting a shared bill
version: 1.0.0
locale: en
description: A small generic course used to test the course format and its controls.
layout: card
variants:
  - id: full
    label: Full session
    steps:
      sort-expenses: play
      write-rule: play
      check-total: play
  - id: short
    label: Short session
    steps:
      sort-expenses: play
      write-rule: play
      check-total: provided
default_variant: full
lighten_order:
  - sort-expenses
lighten_never:
  - write-rule
---
You guide a learner through the course one step at a time.
Never write the learner's answer for them and never validate it yourself: the card checks.
Wait for the learner to press the check button before moving on.
