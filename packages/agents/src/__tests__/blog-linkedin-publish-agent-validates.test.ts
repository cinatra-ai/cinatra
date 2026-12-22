/**
 * Hermetic regression gate for blog-linkedin-publish-agent.
 *
 * OAS validator gates + 7 structural pins + instruction-contract assertions.
 *
 * At this pin the flow is the ARTIFACT-REFERENCE road: it is handed one pinned
 * artifact revision (linkedinArtifactId + linkedinRepresentationRevisionId),
 * the steps around it read and write the artifact through the host's own
 * primitives. The publishing step itself reaches no blog record. The
 * blog-record road's facts (a generation poll, the post.linkedinDrafts[]
 * extraction, the update-then-publish pair) are therefore negative-asserted
 * rather than required — they are what this pin removed. Since cinatra#6392 the
 * steps in front of the review also have the person pick the blog post, refuse
 * a post that is not on WordPress or already has a LinkedIn post, and write the
 * LinkedIn address back onto the blog post after the post.
 *
 * The pack ships NO screen of its own (cinatra#4150): the run parks on the
 * host's review of the pinned revision (gather_review_target ->
 * post_review_gate, marked cinatra.artifactReview) before the words are read.
 * The flow checks the review's answer in its own steps (review_answer_wrap ->
 * review_answer_check, a jq extract -> review_answer_branch): only the
 * `approved` branch goes on to read_post_text, the host's artifact_content_read
 * of the revision the review approved; every other verdict ends the run in a
 * message node. The pack ships no tool module and no extension_tool step. The
 * publish node is the declared publishing step (publishes: true + publishRows),
 * so the host's publish card is the one stop in front of the outward call.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import {
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  validateOasAgentJson,
} from "../validate-agent-json";

const agentDir = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/blog-linkedin-publish-agent",
);
const oasPath = path.join(agentDir, "cinatra/oas.json");
const packageJsonPath = path.join(agentDir, "package.json");

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;
// cinatra#2090 (epic #2086 S3): this agent ships no skill bundle. Its
// instructions are the `publish` node's system prompt, so the contract
// assertions below read THAT — same bytes, new home.
const skill = [
  (oas as { description?: string }).description ?? "",
  (oas as { $referenced_components: Record<string, { data?: { system?: string } }> })
    .$referenced_components["publish"].data?.system ?? "",
].join("\n\n");
const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;

describe("blog-linkedin-publish-agent OAS validates", () => {
  it("validateOasAgentJson returns [] (no L1 findings)", () => {
    expect(validateOasAgentJson(oas)).toEqual([]);
  });

  it("scanOasForLlmMetadata returns []", () => {
    expect(scanOasForLlmMetadata(oas)).toEqual([]);
  });

  it("scanOasForStartNodeInputsWithoutRequired returns []", () => {
    expect(scanOasForStartNodeInputsWithoutRequired(oas)).toEqual([]);
  });
});

describe("blog-linkedin-publish-agent — 7 structural pins", () => {
  it("Pin 1: agentspec_version + component_type", () => {
    expect(oas.agentspec_version).toBe("26.1.0");
    expect(oas.component_type).toBe("Flow");
  });

  it("Pin 2: packageName matches package.json", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.packageName).toBe(pkg.name);
    expect(meta.packageName).toBe("@cinatra-ai/blog-linkedin-publish-agent");
  });

  it("Pin 3: openai/gpt-5.5 LLM pair, no capabilityRequired", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    const llm = meta.llm as Record<string, unknown>;
    expect(llm.preferredProvider).toBe("openai");
    expect(llm.preferredModel).toBe("gpt-5.5");
    expect(llm.capabilityRequired).toBeUndefined();
  });

  it("Pin 4: no pack screen (no hitlScreens) + toolboxes OMITTED; the publish node is the publishing step", () => {
    const meta = (oas.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.hitlScreens).toBeUndefined();
    expect(meta.toolboxes).toBeUndefined();
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const publishMeta = (components.publish.metadata as Record<string, unknown>).cinatra as Record<
      string,
      unknown
    >;
    expect(publishMeta.publishes).toBe(true);
    // The card shows the words that go out and where they go.
    expect(publishMeta.publishRows).toEqual([
      { label: "Post", input: "postText" },
      { label: "Destination", input: "destinationName" },
    ]);
    // The write-back is NOT a publishing step: one publish card per run.
    const writeMeta = (components.write_address.metadata as Record<string, unknown>).cinatra as Record<
      string,
      unknown
    >;
    expect(writeMeta.publishes).toBe(false);
  });

  it("Pin 4b: the host review of the pinned revision comes before anything is read for publishing", () => {
    type Ref = { $component_ref: string };
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const gather = components.gather_review_target;
    expect(gather, "the flow carries a gather_review_target node").toBeTruthy();
    expect(gather.component_type).toBe("ApiNode");
    const gatherData = gather.data as { tool?: string; input?: Record<string, unknown> };
    expect(gatherData.tool).toBe("artifacts_get");
    expect(gatherData.input?.reviewTargets).toBe(
      '[{"artifactId": "{{ linkedinArtifactId }}", "representationRevisionId": "{{ linkedinRepresentationRevisionId }}"}]',
    );
    const gate = components.post_review_gate;
    expect(gate, "the flow carries a post_review_gate node").toBeTruthy();
    expect(gate.component_type).toBe("InputMessageNode");
    const gateMeta = (gate.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(gateMeta.artifactReview).toEqual({ targetsInput: "reviewTargets" });
    expect(gateMeta.requiresApproval).toBe(true);
    // artifacts_get answers only `{ artifact }`. The target set reaches the gate
    // only because the host echoes the call's input back on this flag, so the
    // gather step's declared output and its edge into the gate's marked input
    // are what carry it.
    expect((gatherData as { result_input_passthrough?: unknown }).result_input_passthrough).toBe(true);
    expect((gather.outputs as Array<{ title: string }>).map((o) => o.title)).toContain("reviewTargets");
    const targetEdges = (
      oas.data_flow_connections as Array<{
        source_node: Ref;
        source_output: string;
        destination_node: Ref;
        destination_input: string;
      }>
    ).filter((e) => e.destination_node.$component_ref === "post_review_gate");
    expect(
      targetEdges.map(
        (e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_input}`,
      ),
    ).toEqual(["gather_review_target.reviewTargets->reviewTargets"]);
    const control = (
      oas.control_flow_connections as Array<{ from_node: Ref; to_node: Ref; from_branch?: string }>
    ).map(
      (e) =>
        `${e.from_node.$component_ref}${e.from_branch ? `[${e.from_branch}]` : ""}->${e.to_node.$component_ref}`,
    );
    expect(control).toEqual([
      // cinatra#6392: first the person picks the blog post this LinkedIn post
      // announces, then the picked post is read and checked, before the review.
      "start->list_blog_posts",
      "list_blog_posts->blog_posts_wrap",
      "blog_posts_wrap->blog_posts_rows",
      "blog_posts_rows->blog_posts_read_branch",
      "blog_posts_read_branch[ok]->blog_post_choice",
      "blog_posts_read_branch[default]->refuse_blog_posts_unreadable",
      "refuse_blog_posts_unreadable->blog_posts_unreadable",
      "blog_posts_unreadable->end",
      "blog_post_choice->blog_pick_wrap",
      "blog_pick_wrap->blog_pick_check",
      "blog_pick_check->blog_pick_branch",
      "blog_pick_branch[picked]->read_blog_post",
      "blog_pick_branch[default]->refuse_blog_post_not_picked",
      "refuse_blog_post_not_picked->blog_post_not_picked",
      "blog_post_not_picked->end",
      "read_blog_post->blog_address_wrap",
      "blog_address_wrap->blog_address_check",
      "blog_address_check->blog_address_branch",
      "blog_address_branch[has-address]->gather_review_target",
      "blog_address_branch[default]->refuse_blog_post_not_published",
      "refuse_blog_post_not_published->blog_post_not_published",
      "blog_post_not_published->end",
      "blog_address_branch[has-linkedin-post]->refuse_blog_post_already_on_linkedin",
      "refuse_blog_post_already_on_linkedin->blog_post_already_on_linkedin",
      "blog_post_already_on_linkedin->end",
      "blog_address_branch[repair]->read_marker_revision",
      "read_marker_revision->repair_linkedin_address",
      "repair_linkedin_address->refuse_blog_post_already_on_linkedin",
      "gather_review_target->post_review_gate",
      "post_review_gate->read_post_record",
      "read_post_record->review_answer_wrap",
      "review_answer_wrap->review_answer_check",
      "review_answer_check->review_answer_branch",
      "review_answer_branch[approved]->read_post_text",
      "review_answer_branch[not-approved]->refuse_review_not_approved",
      "refuse_review_not_approved->review_not_approved",
      "review_answer_branch[other-artifact]->refuse_review_approved_other_artifact",
      "refuse_review_approved_other_artifact->review_approved_other_artifact",
      "review_answer_branch[no-artifact]->refuse_post_under_review_missing",
      "refuse_post_under_review_missing->post_under_review_missing",
      "review_answer_branch[default]->refuse_review_names_no_revision",
      "refuse_review_names_no_revision->review_names_no_revision",
      "review_not_approved->end",
      "review_approved_other_artifact->end",
      "post_under_review_missing->end",
      "review_names_no_revision->end",
      "read_post_text->publish",
      "publish->write_blog_post_address",
      "write_blog_post_address->write_address",
      "write_address->end",
    ]);
  });

  it("Pin 4c: the words read for publishing are the revision the review approved, not the one the run started with", () => {
    // A person can choose Regenerate on the review and approve the successor.
    // The review step answers with the approved target; the flow's own check
    // (review_answer_wrap -> review_answer_check, a jq extract) takes the
    // artifact and the revision from that answer, and read_post_text is the
    // host's artifact_content_read of exactly that revision. The publish step
    // gets the approved artifact and revision from the read step. The start
    // revision feeds only the review itself.
    type Ref = { $component_ref: string };
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const readData = components.read_post_text.data as { tool?: string; input?: Record<string, unknown> };
    expect(readData.tool).toBe("artifact_content_read");
    expect(readData.input?.artifactId).toBe("{{ artifactId }}");
    expect(readData.input?.representationRevisionId).toBe("{{ representationRevisionId }}");
    const edges = (
      oas.data_flow_connections as Array<{
        source_node: Ref;
        source_output: string;
        destination_node: Ref;
        destination_input: string;
      }>
    ).map(
      (e) =>
        `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
    );
    expect(edges.filter((e) => e.includes("->read_post_text.")).sort()).toEqual([
      "review_answer_check.artifactId->read_post_text.artifactId",
      "review_answer_check.representationRevisionId->read_post_text.representationRevisionId",
      "start.cinatra_run_id->read_post_text.cinatra_run_id",
    ]);
    expect(edges).toContain("post_review_gate.reviewApproval->review_answer_wrap.reviewApproval");
    expect(edges).toContain("review_answer_wrap.output->review_answer_check.text");
    expect(edges).toContain("review_answer_check.verdict->review_answer_branch.verdict");
    expect(edges).toContain("read_post_text.artifactId->publish.linkedinArtifactId");
    expect(edges).toContain(
      "read_post_text.representationRevisionId->publish.linkedinRepresentationRevisionId",
    );
    expect(edges).toContain("read_post_text.artifactId->write_address.linkedinArtifactId");
    // The start revision feeds the review and, since #6392, the check that tells
    // a run repairing its own post from a blog post that has another one.
    expect(
      edges.filter((e) => e.startsWith("start.linkedinRepresentationRevisionId->")).sort(),
    ).toEqual([
      "start.linkedinRepresentationRevisionId->blog_address_wrap.linkedinRepresentationRevisionId",
      "start.linkedinRepresentationRevisionId->gather_review_target.linkedinRepresentationRevisionId",
    ]);
  });

  it("Pin 4d: only an approval goes on; each refusal ends the run, and the pack ships no tool module", () => {
    type Ref = { $component_ref: string };
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const branch = components.review_answer_branch;
    expect(branch, "the flow carries a review_answer_branch node").toBeTruthy();
    expect(branch.component_type).toBe("BranchingNode");
    expect(components.review_answer_wrap?.component_type).toBe("PluginTemplateNode");
    expect(components.review_answer_check?.component_type).toBe("PluginExtractNode");
    const control = oas.control_flow_connections as Array<{
      from_node: Ref;
      to_node: Ref;
      from_branch?: string;
    }>;
    // read_post_text is reached from the approved branch alone.
    expect(
      control
        .filter((e) => e.to_node.$component_ref === "read_post_text")
        .map((e) => `${e.from_node.$component_ref}[${e.from_branch ?? ""}]`),
    ).toEqual(["review_answer_branch[approved]"]);
    const refusals = control
      .filter((e) => e.from_node.$component_ref === "review_answer_branch" && e.from_branch !== "approved")
      .map((e) => e.to_node.$component_ref);
    expect([...refusals].sort()).toEqual([
      "refuse_post_under_review_missing",
      "refuse_review_approved_other_artifact",
      "refuse_review_names_no_revision",
      "refuse_review_not_approved",
    ]);
    // Since 0.7.1 each refusal first fails the run through the host's
    // run_refuse, then ends on its message node.
    for (const node of refusals) {
      expect(components[node]?.component_type, node).toBe("ApiNode");
      expect((components[node]?.data as { tool?: unknown } | undefined)?.tool, node).toBe("run_refuse");
      const message = node.slice("refuse_".length);
      expect(
        control.filter((e) => e.from_node.$component_ref === node).map((e) => e.to_node.$component_ref),
        node,
      ).toEqual([message]);
      expect(components[message]?.component_type, message).toBe("OutputMessageNode");
      expect(
        control.filter((e) => e.from_node.$component_ref === message).map((e) => e.to_node.$component_ref),
        message,
      ).toEqual(["end"]);
    }
    // No pack code runs in this flow: no extension_tool step, no tool module.
    const tools = Object.values(components).map((c) => (c.data as { tool?: unknown } | undefined)?.tool);
    expect(tools).not.toContain("extension_tool");
    expect(((pkg.cinatra ?? {}) as { tools?: unknown }).tools).toBeUndefined();
  });

  it("Pin 5: single ApiNode targeting templated /api/llm-bridge, agent_id, no skill_source_path", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const publish = components.publish as Record<string, unknown>;
    expect(publish.component_type).toBe("ApiNode");
    expect(publish.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    const data = publish.data as Record<string, unknown>;
    expect(data.agent_id).toBe("blog-linkedin-publish-agent");
    expect(data.skill_source_path).toBeUndefined();
  });

  it("Pin 6: StartNode required + hidden cover", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const start = components.start as Record<string, unknown>;
    const meta = (start.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(meta.required).toEqual([
      "linkedinArtifactId",
      "linkedinRepresentationRevisionId",
      "linkedinAccountId",
      "destinationType",
      "destinationId",
      "destinationName",
    ]);
    // The blog post is not a start input: the run asks the person to pick it.
    expect(meta.hidden).toEqual(["linkedinAccountName", "cinatra_run_id"]);
  });

  it("Pin 7: EndNode outputs", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const end = components.end as Record<string, unknown>;
    const outputs = end.outputs as Array<{ title: string }>;
    const titles = outputs.map((o) => o.title).sort();
    expect(titles).toEqual([
      "addressWritten",
      "approved",
      "linkedinArtifactId",
      "linkedinPostExternalId",
      "linkedinPostUrl",
      "linkedinRepresentationRevisionId",
      "summary",
    ]);
  });
});

describe("blog-linkedin-publish-agent — inline instruction contract", () => {
  it("takes an artifact reference, never raw text and never a blog record", () => {
    expect(skill).toContain("never raw text and never a blog record");
    expect(skill).toContain("artifacts_get + artifact_content_read");
    // Defensive: the blog-record road's obsolete BackgroundProcessRunStatus
    // string must not come back with it.
    const wrongMatches = skill.match(/status === "completed"/g);
    expect(wrongMatches ?? []).toEqual([]);
  });

  it("reaches no blog record and polls no generation", () => {
    expect(skill).toContain("you never reach a blog record");
    expect(skill).not.toContain("blog_project_get");
    // There never was a linkedinPublishGeneration field, and the artifact road
    // polls no generation at all. Negative-assert both.
    expect(skill).not.toContain("linkedinPublishGeneration");
  });

  it("publishes the revision the review approved, not a draft row", () => {
    expect(skill).toContain("THE REVISION THE REVIEW APPROVED");
    expect(skill).toContain("linkedinRepresentationRevisionId");
    expect(skill).not.toMatch(/post\.linkedinDrafts/);
  });

  it("names the destination cover it is given, with no draft-status filter", () => {
    expect(skill).toContain("linkedinAccountId");
    expect(skill).toContain("destinationId");
    expect(skill).toContain("linkedinPostExternalId");
    // Nothing is filtered by a draft entry's status any more: the flow is handed
    // ONE pinned artifact revision, never a list of draft rows.
    expect(skill).not.toMatch(/status === "draft"/);
  });

  it("names the connector's publish primitive, and runs only behind the host's publish confirmation", () => {
    expect(skill).toContain("linkedin_post_publish");
    expect(skill).toContain("the run stops in front of it on the host's publish confirmation");
    // Copy changes belong to the review, not to this step.
    expect(skill).toContain("A person who wants different words changes them on the review, not here.");
    // The operator-edit road (update-then-publish on the blog record) is gone.
    expect(skill).not.toContain("blog_post_publish_linkedin_update");
    expect(skill).not.toContain("blog_post_publish_linkedin_publish");
  });

  it("names no pack renderer key: the host's review and publish cards replace the pack screen", () => {
    expect(skill).not.toContain("@cinatra-ai/blog-linkedin-publish-agent:draft-review");
    expect(skill).not.toContain("x-renderer");
  });

  it("declares no field renderer: a run never stops on a pack screen", () => {
    const cinatra = (pkg.cinatra ?? {}) as Record<string, unknown>;
    expect(cinatra.fieldRenderers).toBeUndefined();
  });

  it("the failure and partial envelopes carry exactly the declared output keys, approved, and the empty patch", () => {
    const components = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const declared = (components.publish.outputs as Array<{ title: string }>).map((o) => o.title).sort();
    const envelopeAfter = (heading: string) => {
      const at = skill.indexOf(heading);
      expect(at, heading).toBeGreaterThan(-1);
      const block = /```json\n([\s\S]*?)\n```/.exec(skill.slice(at));
      expect(block, `the recipe spells out: ${heading}`).toBeTruthy();
      return JSON.parse(block![1]) as Record<string, unknown>;
    };
    const failure = envelopeAfter("The failure envelope, with a one-line `summary` that names the cause");
    expect(Object.keys(failure).sort()).toEqual(declared);
    expect(failure.approved).toBe(true);
    expect(failure.addressWritten).toBe(false);
    expect(failure.linkedinPostUrl).toBe("");
    expect(failure.linkedinPostExternalId).toBe("");
    expect(failure.addressPatch).toEqual({
      linkedinPublishedUrl: "",
      linkedinPublishedExternalId: "",
      linkedinPublishedRevisionId: "",
    });
    // The partial envelope (LinkedIn returned only an address or only an id)
    // carries the same empty patch, so its write-back writes nothing either.
    const partial = envelopeAfter("The partial envelope");
    expect(Object.keys(partial).sort()).toEqual(declared);
    expect(partial.addressWritten).toBe(false);
    expect(partial.addressPatch).toEqual(failure.addressPatch);
  });
});

// cinatra#3564 — THE POINT OF THIS PIN, pinned positively so it cannot quietly
// go away: after the post is published the run writes the published address
// BACK onto the post's artifact. The declaration is what makes it reach the
// artifact at all — an object level with no declared members is asked for
// closed and empty — so the declaration AND the write-back road it feeds are
// both pinned here. Without these three cases the write_address node could be
// deleted and every other case in this file would still pass.
describe("blog-linkedin-publish-agent — the published address reaches the artifact (#3564)", () => {
  type Ref = { $component_ref: string };
  const components = () => oas.$referenced_components as Record<string, Record<string, unknown>>;
  const MEMBERS = [
    "linkedinPublishedExternalId",
    "linkedinPublishedRevisionId",
    "linkedinPublishedUrl",
  ];

  it("the publish step declares its address patch with exactly its three members, all required", () => {
    const outputs = components().publish.outputs as Array<Record<string, unknown>>;
    const patch = outputs.find((o) => o.title === "addressPatch");
    expect(patch, "the publish step declares an addressPatch output").toBeTruthy();
    expect(patch?.type).toBe("object");
    const schema = (patch?.json_schema ?? {}) as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(MEMBERS);
    expect([...(schema.required ?? [])].sort()).toEqual(MEMBERS);
  });

  it("a write-back node merges that patch onto the SAME artifact through objects_update", () => {
    const write = components().write_address;
    expect(write, "the flow carries a write_address node").toBeTruthy();
    expect(write.component_type).toBe("ApiNode");
    expect(write.url).toBe("{{CINATRA_BASE_URL}}/api/agents/passthrough");
    expect(write.http_method).toBe("POST");
    const data = write.data as { tool?: string; input?: Record<string, unknown> };
    expect(data.tool).toBe("objects_update");
    // The artifact written to is the one this run was handed — never a new one.
    expect(data.input?.objectId).toBe("{{ linkedinArtifactId }}");
    // The leaf writes the patch only when each of its three members is present
    // and non-empty. A run that published nothing renders the empty patch {},
    // and objects_update writes nothing for an empty patch (no new version, no
    // history or outbox row).
    const leaf = String(data.input?.data ?? "");
    expect(leaf.startsWith("{# pyagentspec-input-hint: {{ addressPatch }} #}")).toBe(true);
    for (const member of MEMBERS) {
      expect(leaf).toContain(`('${member}' in addressPatch and addressPatch['${member}'])`);
    }
    expect(leaf.endsWith("%}{{ addressPatch | tojson }}{% else %}{}{% endif %}")).toBe(true);
  });

  it("the write-back runs after the publish step, before the end, on the publish step's patch", () => {
    const control = (
      oas.control_flow_connections as Array<{ from_node: Ref; to_node: Ref }>
    ).map((e) => `${e.from_node.$component_ref}->${e.to_node.$component_ref}`);
    expect(control).toContain("publish->write_blog_post_address");
    expect(control).toContain("write_blog_post_address->write_address");
    expect(control).toContain("write_address->end");
    const flows = oas.data_flow_connections as Array<{
      source_node: Ref;
      source_output: string;
      destination_node: Ref;
      destination_input: string;
    }>;
    const patchEdge = flows.find(
      (e) =>
        e.source_node.$component_ref === "publish" &&
        e.source_output === "addressPatch" &&
        e.destination_node.$component_ref === "write_address" &&
        e.destination_input === "addressPatch",
    );
    expect(patchEdge, "the publish step's addressPatch feeds the write-back").toBeTruthy();
  });
});

// cinatra#6392 — a rule core's own code enforced (a LinkedIn post only after the
// blog post is on WordPress, and one LinkedIn post per blog post) is preserved
// as the agent's own steps. Pinned here so the pin cannot move to a revision of
// the agent that quietly lost either refusal or the record that carries the
// second one.
describe("blog-linkedin-publish-agent — one LinkedIn post per blog post, after WordPress (#6392)", () => {
  type Ref = { $component_ref: string };
  const components = () => oas.$referenced_components as Record<string, Record<string, unknown>>;
  const control = () =>
    oas.control_flow_connections as Array<{ from_node: Ref; to_node: Ref; from_branch?: string }>;
  const next = (from: string, branch?: string) =>
    control()
      .filter((e) => e.from_node.$component_ref === from && (e.from_branch ?? undefined) === branch)
      .map((e) => e.to_node.$component_ref);

  // The blog post's check is run as the runtime runs it: the template step
  // renders its text from the blog post record and the run's revision, the
  // extract step runs one jq program per output on that text (the jq command
  // line tool, as the agent's own tests do), and the branch step follows the
  // mapping it declares. What a case reads is where the run goes next, and the
  // values the repair step is given.
  const RUN_REVISION = "rev-run";
  const WP_URL = "https://blog.example.com/post/";
  const LI_URL = "https://www.linkedin.example/feed/update/1/";
  const LI_ID = "urn:li:share:1";
  const SLOT = /\{\{\s*([A-Za-z_]\w*)\s*\|\s*tojson\s*\|\s*replace\('`',\s*'\\\\u0060'\)\s*\}\}/g;
  const decide = (artifact: Record<string, unknown>, revision = RUN_REVISION) => {
    const wrap = components().blog_address_wrap as { template: string };
    const inputs: Record<string, unknown> = { artifact, linkedinRepresentationRevisionId: revision };
    const template = wrap.template.replace(/\{#[\s\S]*?#\}/g, "");
    expect(template.replace(SLOT, ""), "the template has only the slot form").not.toMatch(/\{\{|\{%/);
    const text = template.replace(SLOT, (_m, name: string) => {
      expect(Object.hasOwn(inputs, name), `the slot ${name} has an input`).toBe(true);
      return JSON.stringify(inputs[name] ?? null).replace(/`/g, "\\u0060");
    });
    const check = components().blog_address_check as {
      outputs: Array<{ title: string; default: string }>;
      output_values: Record<string, string>;
    };
    const out: Record<string, string> = {};
    for (const o of check.outputs) {
      const answer = JSON.parse(
        execFileSync("jq", ["-c", check.output_values[o.title]], { input: text, encoding: "utf8" }),
      ) as string | null;
      out[o.title] = answer === null ? o.default : answer;
    }
    const mapping = (components().blog_address_branch as { mapping: Record<string, string> }).mapping;
    const branch = mapping[out.verdict] ?? "default";
    return {
      verdict: out.verdict,
      markerUrl: out.markerUrl,
      markerId: out.markerId,
      markerRevision: out.markerRevision,
      branch,
      goesTo: next("blog_address_branch", branch),
    };
  };
  /** The patch a step's `{% if a and b %}{{ {'k': v} | tojson }}{% else %}{}{% endif %}` leaf renders. */
  const patchOf = (leaf: string, vars: Record<string, string>) => {
    const m = /^\{#[\s\S]*?#\}\{% if ([^%]+) %\}\{\{ \{([^}]*)\} \| tojson \}\}\{% else %\}\{\}\{% endif %\}$/.exec(leaf);
    expect(m, "the leaf has the form this test renders").toBeTruthy();
    const pairs = [...m![2].matchAll(/'(\w+)': (\w+)/g)].map((x) => [x[1], x[2]] as const);
    // The condition is only variable names, `and`, `or` and brackets.
    const tokens = m![1].match(/\(|\)|\w+/g) ?? [];
    expect(tokens.join(" ").length, "the condition is read whole").toBeGreaterThan(0);
    let at = 0;
    const orExpr = (): boolean => {
      let value = andExpr();
      while (tokens[at] === "or") {
        at += 1;
        const right = andExpr();
        value = value || right;
      }
      return value;
    };
    const andExpr = (): boolean => {
      let value = atom();
      while (tokens[at] === "and") {
        at += 1;
        const right = atom();
        value = value && right;
      }
      return value;
    };
    const atom = (): boolean => {
      const token = tokens[at];
      at += 1;
      if (token === "(") {
        const inner = orExpr();
        expect(tokens[at], "a closing bracket").toBe(")");
        at += 1;
        return inner;
      }
      expect(token, "a variable name").toMatch(/^[A-Za-z_]\w*$/);
      return Boolean(vars[token]);
    };
    const holds = orExpr();
    expect(at, "the whole condition is read").toBe(tokens.length);
    return holds ? Object.fromEntries(pairs.map(([key, name]) => [key, vars[name]])) : {};
  };

  it("the blog post is picked and read before the review, the publish card or any LinkedIn call", () => {
    const listData = components().list_blog_posts.data as { tool?: string };
    expect(listData.tool).toBe("artifacts_list");
    const readData = components().read_blog_post.data as { tool?: string };
    expect(readData.tool).toBe("artifacts_get");
    expect(components().blog_post_choice.component_type).toBe("InputMessageNode");
    expect(next("start")).toEqual(["list_blog_posts"]);
    // The only road from the blog post's check to the review is the has-address branch.
    expect(
      control()
        .filter((e) => e.to_node.$component_ref === "gather_review_target")
        .map((e) => `${e.from_node.$component_ref}[${e.from_branch ?? ""}]`),
    ).toEqual(["blog_address_branch[has-address]"]);
  });

  it("no published WordPress address: the check sends the run to the refusal, which says why, before the review", () => {
    // Each of these blog posts has no usable WordPress address, a LinkedIn
    // address or id beside it changes nothing (WordPress first).
    const linkedin = {
      linkedinPublishedUrl: LI_URL,
      linkedinPublishedExternalId: LI_ID,
      linkedinPublishedRevisionId: RUN_REVISION,
    };
    for (const artifact of [
      { artifactId: "blog-1" },
      { artifactId: "blog-1", wordpressPublishedUrl: "" },
      { artifactId: "blog-1", wordpressPublishedUrl: "  \u00a0\t " },
      { artifactId: "blog-1", wordpressPublishedUrl: 7 },
      { artifactId: "blog-1", ...linkedin },
    ]) {
      const decision = decide(artifact);
      expect(decision.verdict, JSON.stringify(artifact)).toBe("no-address");
      expect(decision.goesTo, JSON.stringify(artifact)).toEqual(["refuse_blog_post_not_published"]);
    }
    // And a post with an address, and no LinkedIn post, is let through to the review.
    const open = decide({ artifactId: "blog-1", wordpressPublishedUrl: WP_URL });
    expect(open.verdict).toBe("has-address");
    expect(open.goesTo).toEqual(["gather_review_target"]);
    expect(
      decide({ artifactId: "blog-1", wordpressPublishedUrl: WP_URL, linkedinPublishedUrl: " ", linkedinPublishedExternalId: "" })
        .goesTo,
    ).toEqual(["gather_review_target"]);
    const refuse = components().refuse_blog_post_not_published;
    const data = refuse.data as { tool?: string; input?: { sentence?: string } };
    expect(data.tool).toBe("run_refuse");
    expect(data.input?.sentence).toContain("Publish the blog post on WordPress before publishing on LinkedIn");
    expect(next("refuse_blog_post_not_published")).toEqual(["blog_post_not_published"]);
    expect(next("blog_post_not_published")).toEqual(["end"]);
  });

  it("a blog post that already has a LinkedIn post: the check sends the run to the refusal, which says why, nothing is posted", () => {
    const base = { artifactId: "blog-1", wordpressPublishedUrl: WP_URL };
    for (const artifact of [
      { ...base, linkedinPublishedUrl: LI_URL },
      { ...base, linkedinPublishedExternalId: LI_ID },
      { ...base, linkedinPublishedUrl: LI_URL, linkedinPublishedExternalId: LI_ID },
      // The post went out from another LinkedIn post revision: no repair, a refusal.
      { ...base, linkedinPublishedUrl: LI_URL, linkedinPublishedExternalId: LI_ID, linkedinPublishedRevisionId: "rev-other" },
      // A partial marker (no revision) is also a post that exists.
      { ...base, linkedinPublishedUrl: LI_URL, linkedinPublishedExternalId: LI_ID, linkedinPublishedRevisionId: " " },
    ]) {
      const decision = decide(artifact);
      expect(decision.verdict, JSON.stringify(artifact)).toBe("has-linkedin-post");
      expect(decision.goesTo, JSON.stringify(artifact)).toEqual(["refuse_blog_post_already_on_linkedin"]);
    }
    const refuse = components().refuse_blog_post_already_on_linkedin;
    const data = refuse.data as { tool?: string; input?: { sentence?: string } };
    expect(data.tool).toBe("run_refuse");
    expect(data.input?.sentence).toContain("A LinkedIn post has already been published for this blog post");
    expect(next("refuse_blog_post_already_on_linkedin")).toEqual(["blog_post_already_on_linkedin"]);
    expect(next("blog_post_already_on_linkedin")).toEqual(["end"]);
  });

  it("a partial earlier run is repaired from the blog post's values and refused, never posted again", () => {
    const marked = {
      artifactId: "blog-1",
      wordpressPublishedUrl: WP_URL,
      linkedinPublishedUrl: LI_URL,
      linkedinPublishedExternalId: LI_ID,
      linkedinPublishedRevisionId: RUN_REVISION,
    };
    // Only a blog post marked with THIS run's revision reaches the repair.
    const decision = decide(marked);
    expect(decision.verdict).toBe("repair");
    expect(decision.goesTo).toEqual(["read_marker_revision"]);
    expect(decision).toMatchObject({ markerUrl: LI_URL, markerId: LI_ID, markerRevision: RUN_REVISION });
    expect(decide(marked, "rev-other").goesTo).toEqual(["refuse_blog_post_already_on_linkedin"]);

    // The marker revision is proven to belong to THIS run's LinkedIn post artifact.
    const proof = components().read_marker_revision.data as { tool?: string; input?: Record<string, unknown> };
    expect(proof.tool).toBe("artifact_content_read");
    expect(proof.input?.artifactId).toBe("{{ linkedinArtifactId }}");
    expect(proof.input?.representationRevisionId).toBe("{{ markerRevision }}");
    expect(next("read_marker_revision")).toEqual(["repair_linkedin_address"]);

    // The repair writes the blog post's three values onto that artifact.
    const repair = components().repair_linkedin_address.data as { tool?: string; input?: { objectId?: string; data?: string } };
    expect(repair.tool).toBe("objects_update");
    expect(repair.input?.objectId).toBe("{{ linkedinArtifactId }}");
    const edges = (
      oas.data_flow_connections as Array<{
        source_node: Ref;
        source_output: string;
        destination_node: Ref;
        destination_input: string;
      }>
    ).map(
      (e) =>
        `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
    );
    for (const edge of [
      "start.linkedinArtifactId->read_marker_revision.linkedinArtifactId",
      "blog_address_check.markerRevision->read_marker_revision.markerRevision",
      "read_marker_revision.artifactId->repair_linkedin_address.linkedinArtifactId",
      "read_marker_revision.representationRevisionId->repair_linkedin_address.markerRevision",
      "blog_address_check.markerUrl->repair_linkedin_address.markerUrl",
      "blog_address_check.markerId->repair_linkedin_address.markerId",
    ]) {
      expect(edges, edge).toContain(edge);
    }
    const leaf = String(repair.input?.data ?? "");
    expect(
      patchOf(leaf, { markerUrl: decision.markerUrl, markerId: decision.markerId, markerRevision: RUN_REVISION }),
    ).toEqual({
      linkedinPublishedUrl: LI_URL,
      linkedinPublishedExternalId: LI_ID,
      linkedinPublishedRevisionId: RUN_REVISION,
    });
    // A value that is missing writes nothing: the empty patch.
    expect(patchOf(leaf, { markerUrl: LI_URL, markerId: "", markerRevision: RUN_REVISION })).toEqual({});
    // The repair ends on the same refusal as a blog post that has a LinkedIn post.
    expect(next("repair_linkedin_address")).toEqual(["refuse_blog_post_already_on_linkedin"]);
  });

  it("after the post, the address is written onto the PICKED blog post, then onto the LinkedIn artifact", () => {
    const write = components().write_blog_post_address;
    expect(write.component_type).toBe("ApiNode");
    const data = write.data as { tool?: string; input?: Record<string, unknown> };
    expect(data.tool).toBe("objects_update");
    expect(data.input?.objectId).toBe("{{ blogPostArtifactId }}");
    const leaf = String(data.input?.data ?? "");
    // The values written are what LinkedIn returned and the revision posted.
    const done = {
      linkedinPostUrl: LI_URL,
      linkedinPostExternalId: LI_ID,
      linkedinRepresentationRevisionId: RUN_REVISION,
    };
    expect(patchOf(leaf, done)).toEqual({
      linkedinPublishedUrl: LI_URL,
      linkedinPublishedExternalId: LI_ID,
      linkedinPublishedRevisionId: RUN_REVISION,
    });
    expect(patchOf(leaf, { ...done, linkedinPostExternalId: "" })).toEqual({
      linkedinPublishedUrl: LI_URL,
      linkedinPublishedExternalId: "",
      linkedinPublishedRevisionId: RUN_REVISION,
    });
    // A run that posted nothing writes nothing onto the blog post.
    expect(patchOf(leaf, { ...done, linkedinPostUrl: "", linkedinPostExternalId: "" })).toEqual({});
    const flows = oas.data_flow_connections as Array<{
      source_node: Ref;
      source_output: string;
      destination_node: Ref;
      destination_input: string;
    }>;
    const edge = flows.find(
      (e) =>
        e.source_node.$component_ref === "blog_pick_check" &&
        e.source_output === "artifactId" &&
        e.destination_node.$component_ref === "write_blog_post_address" &&
        e.destination_input === "blogPostArtifactId",
    );
    expect(edge, "the picked blog post's id feeds the write onto the blog post").toBeTruthy();
  });

  it("the blog post type's data schema declares the members the write onto the blog post carries", () => {
    // An object level whose members are not declared is written closed and
    // empty, so the second-post refusal would never see the address.
    const blogPostPackage = JSON.parse(
      fs.readFileSync(path.resolve(agentDir, "../blog-post-artifact/package.json"), "utf8"),
    ) as {
      cinatra: {
        artifact: {
          objectTypes: Array<{
            type: string;
            schema: { properties: Record<string, { type?: string }>; "x-cinatra-published"?: Record<string, string> };
          }>;
        };
      };
    };
    // The type the run lists and reads is the one the schema must declare.
    const listed = (components().list_blog_posts.data as { input?: { types?: string[] } }).input?.types;
    expect(listed, "the run lists exactly one blog post type").toHaveLength(1);
    const post = blogPostPackage.cinatra.artifact.objectTypes.find((t) => t.type === listed![0]);
    expect(post, "the blog post object type").toBeTruthy();
    const write = components().write_blog_post_address.data as { input?: { data?: string } };
    const written = [...String(write.input?.data ?? "").matchAll(/'(linkedinPublished\w+)':/g)].map((m) => m[1]);
    expect([...written].sort()).toEqual([
      "linkedinPublishedExternalId",
      "linkedinPublishedRevisionId",
      "linkedinPublishedUrl",
    ]);
    for (const key of written) {
      expect(post!.schema.properties[key]?.type, `${key} is a declared string member`).toBe("string");
      expect(post!.schema["x-cinatra-published"]?.[key], `${key} is a declared published field`).toBeTruthy();
    }
  });
});
