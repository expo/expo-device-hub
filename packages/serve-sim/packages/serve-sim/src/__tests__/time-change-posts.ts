/** What one app's launch fixture recorded of one change. */
export interface ChangePosts {
  app: string;
  /** Darwin significant time changes it counted before the change. */
  before: number;
  /** Counted in its first record with the new value. */
  applied: number;
  /** When it wrote that record: host uptime, in ms. */
  appliedAt: number;
  /** Counted once no more posts came. */
  after: number;
}

/**
 * Apps that apply a change less than this apart share its post: the first claim runs 250 ms after
 * the first apply, and the other 100 ms allow for the time from an apply to its record.
 */
const TOGETHER_MS = 150;

/** How far apart the apps applied a change, in ms, by their first records with the new value. */
function appliedApart(apps: ChangePosts[]): number {
  const times = apps.map(({ appliedAt }) => appliedAt);
  return Math.max(...times) - Math.min(...times);
}

/** The posts of the change: the most that one app counted. */
function postCount(apps: ChangePosts[]): number {
  return Math.max(...apps.map(({ before, after }) => after - before));
}

/**
 * What is wrong with the posts of one change, as the time capabilities promise them
 * (Sources/ServeSimCapabilityLoader/significant-time-change.h); empty when nothing is. The apps
 * that apply a change before its post goes out share that post, and an app that applies it later
 * claims one more. So each app gets a post after its own apply, every app counts the same posts,
 * there is at most one post for each app, and apps that apply the change together share one.
 */
export function changePostProblems(apps: ChangePosts[]): string[] {
  const problems: string[] = [];
  for (const { app, before, applied, after } of apps) {
    if (after <= applied) {
      problems.push(`${app} got no post after its own apply (${applied - before} before it)`);
    }
  }
  const counts = apps.map(({ before, after }) => after - before);
  const posts = postCount(apps);
  if (counts.some((count) => count !== posts)) {
    const each = apps.map(({ app }, index) => `${app} ${counts[index]}`).join(", ");
    problems.push(`the apps counted different posts: ${each}`);
  }
  if (posts > apps.length) problems.push(`${posts} posts for ${apps.length} apps`);
  const apart = appliedApart(apps);
  if (apart < TOGETHER_MS && posts !== 1) {
    problems.push(
      `the apps applied the change ${apart.toFixed(0)} ms apart, so they share one post, but got ${posts}`,
    );
  }
  return problems;
}

/**
 * For a test that checks that apps share the post of a change from the same write: why their
 * posts cannot show it, or null when they can. Use it after changePostProblems found nothing. Two
 * posts can be right when the apps apply the change TOGETHER_MS or more apart, but images that
 * each post the change give the same counts. So then only one post shows the shared post.
 */
export function sharedPostUnchecked(apps: ChangePosts[]): string | null {
  const posts = postCount(apps);
  const apart = appliedApart(apps);
  if (posts === 1 || apart < TOGETHER_MS) return null;
  return `the apps applied the change ${apart.toFixed(0)} ms apart and got ${posts} posts`;
}
