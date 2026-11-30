<!-- whatsnext:start -->
## whatsnext

`wn` is the whatsnext command. If `wn` is not found, run `install-hooks` from the whatsnext checkout.

- At the start of every session run `wn status` and act on what it shows (or read the active task's progress file in `docs/project/progress/`).
- When the user types `wrap up` and no whatsnext hook answered, run `wn wrap-up-instructions` and follow it to write the handoff note.
- Keep the progress file current: `wn progress next "<text>"` sets the next action; `wn progress stamp` records the state.
- The plan is `docs/project/PLAN.md`. When an item is done, prove it: `wn plan done <id> --verify "<cmd>"`.
- To add work to the plan, ask the user first, then use `wn plan add` with a done means for each item.
- When you offer plan items to pick, give each a short overview first: what it is, how it will work, its impact and importance.
<!-- whatsnext:end -->
