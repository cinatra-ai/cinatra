/**
 * The made-up content of the test site, written and read through the command
 * line of the site's own container (wp-cli, drush), as the wp-drupal UAT seeds
 * it. No site login is used.
 */
import { execFileSync } from "node:child_process";

export type SiteKind = "wordpress" | "drupal";

export type SiteEntry = { title: string; body: string; published: boolean };

export type TestSite = {
  agentSlug: "wordpress-agent" | "drupal-agent";
  /** The run input that names the entry. */
  entryField: "postId" | "nodeId";
  /** The id under which the application knows this site. */
  instanceId(): string;
  /** Whether the entry a run changes is published (see the spec's header). */
  startsPublished: boolean;
  /** An entry made up for one run, published or a draft; returns its id. */
  create(title: string, body: string, published: boolean): string;
  /** The newest saved state of the entry: for Drupal its latest revision. */
  read(id: string): SiteEntry;
  /** The public path of the entry on the site. */
  publicPath(id: string): string;
};

function inContainer(container: string, args: string[]): string {
  return execFileSync("docker", ["exec", container, ...args], { encoding: "utf8", timeout: 120_000 }).trim();
}

function wordpress(container: string): TestSite {
  const wp = (args: string[]) => inContainer(container, ["wp", ...args, "--allow-root"]);
  return {
    agentSlug: "wordpress-agent",
    entryField: "postId",
    instanceId: () => wp(["option", "get", "cinatra_instance_id"]),
    startsPublished: true,
    create: (title, body, published) =>
      wp([
        "post",
        "create",
        "--post_type=post",
        `--post_title=${title}`,
        `--post_content=${body}`,
        `--post_status=${published ? "publish" : "draft"}`,
        "--porcelain",
      ]),
    read: (id) => {
      const row = JSON.parse(wp(["post", "get", id, "--fields=post_title,post_content,post_status", "--format=json"])) as {
        post_title: string;
        post_content: string;
        post_status: string;
      };
      return { title: row.post_title, body: row.post_content, published: row.post_status === "publish" };
    },
    publicPath: (id) => `?p=${id}`,
  };
}

function drupal(container: string): TestSite {
  const drush = (args: string[]) => inContainer(container, ["drush", "--root=/drupal/web", ...args]);
  const storage = "\\Drupal::entityTypeManager()->getStorage('node')";
  return {
    agentSlug: "drupal-agent",
    entryField: "nodeId",
    instanceId: () => drush(["config:get", "cinatra.settings", "instance_id", "--format=string"]),
    // The title and the body are made up by the spec and hold no quote mark.
    startsPublished: false,
    create: (title, body, published) =>
      drush([
        "ev",
        `$n = ${storage}->create(['type' => 'article', 'title' => '${title}', ` +
          `'body' => ['value' => '${body}', 'format' => 'basic_html'], 'status' => ${published ? 1 : 0}]); $n->save(); print $n->id();`,
      ]),
    read: (id) => {
      const out = drush([
        "ev",
        `$s = ${storage}; $n = $s->loadRevision($s->getLatestRevisionId(${Number(id)})); ` +
          `print json_encode([$n->getTitle(), $n->get('body')->value, $n->isPublished()]);`,
      ]);
      const [title, body, published] = JSON.parse(out) as [string, string, boolean];
      return { title, body, published };
    },
    publicPath: (id) => `node/${id}`,
  };
}

export function testSite(kind: SiteKind, container: string | undefined): TestSite {
  return kind === "wordpress" ? wordpress(container ?? "cinatra-wordpress-1") : drupal(container ?? "cinatra-drupal-1");
}
