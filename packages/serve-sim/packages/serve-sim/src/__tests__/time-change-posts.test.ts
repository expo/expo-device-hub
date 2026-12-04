import { describe, expect, test } from "bun:test";

import { changePostProblems, sharedPostUnchecked, type ChangePosts } from "./time-change-posts";

// The rules the time-zone and clock E2E tests apply to the posts of one change, checked on
// records such as the launch fixture writes.

function app(name: string, before: number, applied: number, appliedAt: number, after: number) {
  return { app: name, before, applied, appliedAt, after } satisfies ChangePosts;
}

describe("the significant time changes of one change", () => {
  test("two apps that apply a change together share one post", () => {
    expect(
      changePostProblems([app("first", 3, 3, 1_000, 4), app("second", 3, 3, 1_040, 4)]),
    ).toEqual([]);
  });

  test("an app that applies a change after its post went out gets one more", () => {
    // The second app applied 400 ms after the first, so the first app's post, 250 ms after its
    // own apply, came before the second app's apply.
    expect(
      changePostProblems([app("first", 0, 0, 1_000, 2), app("second", 0, 1, 1_400, 2)]),
    ).toEqual([]);
  });

  test("an app that got its only post before its own apply fails", () => {
    expect(
      changePostProblems([app("first", 0, 0, 1_000, 1), app("second", 0, 1, 1_400, 1)]),
    ).toEqual(["second got no post after its own apply (1 before it)"]);
  });

  test("a second post for apps that applied a change together fails", () => {
    expect(
      changePostProblems([app("first", 0, 0, 1_000, 2), app("second", 0, 0, 1_100, 2)]),
    ).toEqual(["the apps applied the change 100 ms apart, so they share one post, but got 2"]);
  });

  test("more posts than apps fail", () => {
    expect(
      changePostProblems([app("first", 0, 0, 1_000, 3), app("second", 0, 1, 1_400, 3)]),
    ).toEqual(["3 posts for 2 apps"]);
  });

  test("apps that counted different posts fail", () => {
    expect(
      changePostProblems([app("first", 0, 0, 1_000, 2), app("second", 0, 1, 1_400, 3)]),
    ).toEqual(["the apps counted different posts: first 2, second 3", "3 posts for 2 apps"]);
  });
});

describe("the shared post of apps that get a change from the same write", () => {
  test("two posts from apps that applied the change 150 ms or more apart cannot show it", () => {
    // Each app posted the change. The rules let it pass, as the later app may have applied the
    // change after its post went out.
    const perApp = [app("first", 0, 0, 1_000, 2), app("second", 0, 0, 1_160, 2)];
    expect(changePostProblems(perApp)).toEqual([]);
    expect(sharedPostUnchecked(perApp)).toBe(
      "the apps applied the change 160 ms apart and got 2 posts",
    );
  });

  test("one post shows it, however far apart the apps applied the change", () => {
    expect(
      sharedPostUnchecked([app("first", 3, 3, 1_000, 4), app("second", 3, 3, 1_400, 4)]),
    ).toBeNull();
  });

  test("for apps that applied the change together, the rules check it", () => {
    const perApp = [app("first", 0, 0, 1_000, 2), app("second", 0, 0, 1_100, 2)];
    expect(changePostProblems(perApp)).not.toEqual([]);
    expect(sharedPostUnchecked(perApp)).toBeNull();
  });
});
