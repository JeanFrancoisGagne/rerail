
// Run beside the walk cases, with their repository, held take and audit reader.
it("keeps the inner worktree reading made while a command was open", async () => {
  const { main, worktrees, checkouts } = await repository(["w"]);
  const root = join(worktrees[0]!, "lib");
  const file = join(root, "a.py");
  await mkdir(root);
  git(root, "init", "-q", "-b", "first");
  git(root, "config", "core.autocrlf", "false");
  await writeFile(file, "old\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "seed");
  git(root, "switch", "-qc", "other");
  await writeFile(file, "theirs\n");
  git(root, "commit", "-qam", "theirs");
  git(root, "switch", "-q", "first");
  await awaitClockAfter(file);
  const takes = heldTakes(new WorktreeWalks({ gapMs: 0, takeWaitMs: UNREACHED_WAIT_MS, takeLimitMs: UNREACHED_WAIT_MS }));
  const seer = await session(main, checkouts, takes.walks, { nested: [root] });
  // Run from the parent. Using lib as the command folder would register it as a separate worktree.
  await shell(seer.bridge, "ours", async () => {
    await writeFile(file, "ours\n");
    git(root, "commit", "-qam", "ours");
  }, worktrees[0]!);
  await turn(seer);
  await awaitClockAfter(file);
  seer.auditGeneratedEdits.mockClear();
  takes.hold();
  await shell(seer.bridge, "resolve", async () => {
    expect(() => git(root, "merge", "other")).toThrow();
    await writeFile(file, "resolved\n");
    git(root, "commit", "-qam", "resolved");
    await shell(seer.bridge, "other", () => undefined);
    await takes.entered;
  }, worktrees[0]!);
  takes.release();
  await turn(seer);
  expect(judgedEdits(seer)).toStrictEqual([
    { path: "../w/lib/a.py", attribution: "writer", previousText: "ours\n", generatedText: "resolved\n" },
  ]);
});

it.each(["alone", "then a clean merge"])("keeps a deletion carried through a same-tip switch %s", async operation => {
  const { main, worktrees, checkouts } = await repository(["w"]);
  const root = worktrees[0]!;
  await writeFile(join(main, "src", "new.py"), "incoming\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "incoming");
  git(main, "branch", "incoming");
  const seer = await session(main, checkouts, new WorktreeWalks({ gapMs: 0 }));
  await shell(seer.bridge, "remove", () => {
    git(root, "rm", "-q", "src/a.py");
    git(root, "commit", "-qm", "remove");
    git(root, "switch", "-qc", "mine");
    if (operation !== "alone") git(root, "merge", "--no-edit", "incoming");
  }, root);
  await turn(seer);
  expect(judgedEdits(seer)).toStrictEqual([
    { path: "../w/src/a.py", attribution: "writer", previousText: undefined, generatedText: undefined },
  ]);
});
