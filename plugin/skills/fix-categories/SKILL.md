---
name: fix-categories
description: Find and fix uncategorized or wrongly categorized transactions in the user's finance-ca data by adding category rules. Use for "fix my categories", "what's uncategorized", "file X under Y" or after loading new statements.
---

# Fix categories

1. `get_uncategorized`: merchants with no category, most money first.
2. `list_categories` for the names that exist (a sub-category such as Groceries sits under a
   parent such as Food).
3. For each merchant, propose a category and let the user confirm or change it. Then add the
   rules in one call: `set_category_rule` with `rules` holding each
   `{ match_type, pattern, category }`. Each result says how many transactions it filed
   (`transactions_filed`).
4. For one wrong transaction rather than a whole merchant, find its `id` with `query_transactions`
   and add a rule with `match_type: "transaction_id"` and that id as `pattern`.
   To rename or merge a category the user made, use `recategorize` with `rename_category`.
5. Call `get_uncategorized` again and report what is left.

A rule applies to future statements too. Health merchants (pharmacy, dental, vision,
practitioners) are hidden unless the user asks for them; leave them out of the list unless they do.
